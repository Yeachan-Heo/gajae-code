import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Api, KnownApi, Model } from "@gajae-code/ai/core";
import type { NativeExactFileIdentity, NativeExactUnlinkResult } from "@gajae-code/natives";
import { $credentialEnv, getAgentDir, isEnoent, logger } from "@gajae-code/utils";
import * as z from "zod/v4";
import { splitSelectorThinkingSuffix } from "../thinking";
import { withFileLock } from "./file-lock";
import {
	getModelPresetRegistryTestTrustedKeys,
	modelPresetRegistryTestUrlsAllowed,
} from "./internal/model-preset-registry-test-state";
import { type ModelProfileDefinition, type ModelProfileRole, mergeModelProfiles } from "./model-profiles";
import type { ModelsConfig } from "./models-config-schema";

type NativeExactReplacePath = (
	sourcePath: string,
	destinationPath: string,
	expectedSource: NativeExactFileIdentity,
	expectedDestination: NativeExactFileIdentity,
) => NativeExactUnlinkResult;
let nativeExactReplacePath: NativeExactReplacePath | undefined;

type NativeRegistryStateVerification = {
	ok: boolean;
	generations: Array<{ ok: boolean; reason?: string; manifestSignedCanonicalJson?: string }>;
};
type NativeVerifyRegistryStateBytes = (bytes: Buffer) => NativeRegistryStateVerification;
let nativeVerifyRegistryStateBytes: NativeVerifyRegistryStateBytes | undefined;

function verifyRegistryStateBytesNative(bytes: Buffer): NativeRegistryStateVerification {
	nativeVerifyRegistryStateBytes ??= (
		require("@gajae-code/natives") as { verifyRegistryStateBytes: NativeVerifyRegistryStateBytes }
	).verifyRegistryStateBytes;
	return nativeVerifyRegistryStateBytes(bytes);
}

const MODEL_PRESET_REGISTRY_CONTENT_CACHE_MAX = 16;

function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
	const value = cache.get(key);
	if (value === undefined) return undefined;
	cache.delete(key);
	cache.set(key, value);
	return value;
}

function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries = MODEL_PRESET_REGISTRY_CONTENT_CACHE_MAX): void {
	if (cache.has(key)) {
		cache.delete(key);
	} else if (cache.size >= maxEntries) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, value);
}

const generationSourceBytes = new WeakMap<
	AcceptedGeneration,
	{ bytes: Buffer; contentSha256: string; index: number }
>();
const nativeStateVerificationCache = new Map<string, NativeRegistryStateVerification>();
const parsedStateCache = new Map<string, RegistryState>();

function exactReplacePathNative(
	sourcePath: string,
	destinationPath: string,
	expectedSource: NativeExactFileIdentity,
	expectedDestination: NativeExactFileIdentity,
): NativeExactUnlinkResult {
	nativeExactReplacePath ??= (require("@gajae-code/natives") as { exactReplacePath: NativeExactReplacePath })
		.exactReplacePath;
	return nativeExactReplacePath(sourcePath, destinationPath, expectedSource, expectedDestination);
}

export const MODEL_PRESET_REGISTRY_CONTRACT_VERSION = "1.0.0";
export const DEFAULT_MODEL_PRESET_REGISTRY_URL =
	"https://raw.githubusercontent.com/Yeachan-Heo/gajae-code-presets/dev/latest.json";
export const MODEL_PRESET_REGISTRY_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const MODEL_PRESET_REGISTRY_STARTUP_DELAY_MS = 30_000;
export const MODEL_PRESET_REGISTRY_MAX_MANIFEST_BYTES = 64 * 1024;
export const MODEL_PRESET_REGISTRY_MAX_SNAPSHOT_BYTES = 64 * 1024;
export const MODEL_PRESET_REGISTRY_MAX_PROFILES_BYTES = 256 * 1024;
export const MODEL_PRESET_REGISTRY_MAX_PRESETS_BYTES = 4 * 1024 * 1024;
const MODEL_PRESET_REGISTRY_MAX_STATE_BYTES = 32 * 1024 * 1024;
const MODEL_PRESET_REGISTRY_MAX_HISTORY = 4;
const MODEL_PRESET_REGISTRY_MAX_RETENTION_ANCESTRY = 64;
const MODEL_PRESET_REGISTRY_MAX_ERROR_BYTES = 1024;
const MODEL_PRESET_REGISTRY_IDENTITY_SKELETON_CACHE_MAX = 200_000;
const MODEL_PRESET_REGISTRY_FETCH_TIMEOUT_MS = 8_000;
const REVISION_PATTERN = /^[0-9]{8}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const SEMVER_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const SELECTOR_PATTERN = /^[^\s\p{Cc}\p{Cf}]+$/u;
const PRESET_IDENTIFIER_PATTERN = /^[^\s\p{Cc}\p{Cf}]+$/u;
const SAFE_TEXT_PATTERN = /^[^\p{Cc}\p{Cf}]+$/u;
const CONTEXT_PROMOTION_TARGET_PATTERN = /^[a-z0-9][a-z0-9._-]*\/[^\s\p{Cc}\p{Cf}]+$/u;
const ED25519_SIGNATURE_BASE64_PATTERN = /^[A-Za-z0-9+/]{86}==$/;

function isCanonicalEd25519SignatureBase64(value: string): boolean {
	if (!ED25519_SIGNATURE_BASE64_PATTERN.test(value)) return false;
	const decoded = Buffer.from(value, "base64");
	return decoded.length === 64 && decoded.toString("base64") === value;
}

function decodeCanonicalEd25519Signature(value: string): Buffer {
	if (!isCanonicalEd25519SignatureBase64(value)) throw new Error("Registry signature encoding is not canonical.");
	return Buffer.from(value, "base64");
}
const DESCRIPTOR_PATH_PATTERN = /^revisions\/[0-9]{8}\/[a-z]+\.json$/;
const SOURCE_REPOSITORY = "https://github.com/Yeachan-Heo/gajae-code";
const REGISTRY_RAW_PATH_PREFIX = "/Yeachan-Heo/gajae-code-presets/";
const RESERVED_IDENTITY_PREFIXES = ["gjc-", "gajae-", "system-", "internal-", "__"];
const IDENTITY_HOMOGLYPHS = new Map(
	Object.entries({
		а: "a",
		е: "e",
		о: "o",
		р: "p",
		с: "c",
		х: "x",
		у: "y",
		і: "i",
		ј: "j",
		к: "k",
		м: "m",
		т: "t",
		в: "b",
		н: "h",
		Α: "a",
		Β: "b",
		Ε: "e",
		Ζ: "z",
		Η: "h",
		Ι: "i",
		Κ: "k",
		Μ: "m",
		Ν: "n",
		Ο: "o",
		Ρ: "p",
		Τ: "t",
		Υ: "y",
		Χ: "x",
		α: "a",
		β: "b",
		ε: "e",
		ι: "i",
		κ: "k",
		ν: "v",
		ο: "o",
		ρ: "p",
		τ: "t",
		υ: "y",
		χ: "x",
	}),
);

export interface ModelPresetRegistryTrustedKey {
	keyId: string;
	publicKeyPem: string;
	validFrom: string;
	revokedAt?: string;
}

/** Compiled trust roots only. Runtime configuration cannot replace these keys. */
const MODEL_PRESET_REGISTRY_TRUSTED_KEYS: ReadonlyMap<string, ModelPresetRegistryTrustedKey> = new Map([
	[
		"registry-root-2026-01",
		{
			keyId: "registry-root-2026-01",
			publicKeyPem:
				"-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAwDhA/c/hX++M+wcBddFEVSm5gB1tVSjKMZPtlMSlTSQ=\n-----END PUBLIC KEY-----\n",
			validFrom: "2026-01-01T00:00:00.000Z",
		},
	],
]);

const SemverSchema = z.string().max(32).regex(SEMVER_PATTERN);
const RevisionSchema = z.string().regex(REVISION_PATTERN);
const Sha256Schema = z.string().regex(SHA256_PATTERN);
const UtcTimestampSchema = z
	.string()
	.datetime({ offset: false })
	.refine(value => value.endsWith("Z"));
const DescriptorSchema = z
	.object({
		path: z.string().max(128).regex(DESCRIPTOR_PATH_PATTERN),
		sha256: Sha256Schema,
		bytes: z
			.number()
			.int()
			.positive()
			.max(16 * 1024 * 1024),
		count: z.number().int().nonnegative().max(100_000),
	})
	.strict();
const ConsumerCompatibilitySchema = z.object({ minVersion: SemverSchema, maxVersion: SemverSchema }).strict();
const CompatibilitySchema = z.object({ consumerContract: ConsumerCompatibilitySchema }).strict();
const ProvenanceSchema = z
	.object({
		sourceRepository: z.literal(SOURCE_REPOSITORY),
		sourceRevision: z.string().regex(/^[a-f0-9]{40}$/),
		sourcePaths: z
			.array(
				z
					.string()
					.max(256)
					.regex(/^[A-Za-z0-9._/-]+$/),
			)
			.min(1)
			.max(8)
			.refine(values => new Set(values).size === values.length, "Expected unique source paths."),
		generatedBy: z
			.string()
			.max(128)
			.regex(/^[A-Za-z0-9._/@-]+$/),
		generatedAt: UtcTimestampSchema,
	})
	.strict();
const ContentsSchema = z.object({ presets: DescriptorSchema, profiles: DescriptorSchema }).strict();
const ManifestSignedSchema = z
	.object({
		registryRevision: z.number().int().positive().max(99_999_999),
		revision: RevisionSchema,
		publishedAt: UtcTimestampSchema,
		compatibility: CompatibilitySchema,
		snapshot: DescriptorSchema,
		contents: ContentsSchema,
		provenance: ProvenanceSchema,
	})
	.strict();
const SignatureSchema = z
	.object({
		algorithm: z.literal("Ed25519"),
		keyId: z
			.string()
			.min(3)
			.max(64)
			.regex(/^[a-z0-9][a-z0-9._-]+$/),
		value: z
			.string()
			.regex(ED25519_SIGNATURE_BASE64_PATTERN)
			.refine(isCanonicalEd25519SignatureBase64, "Expected canonical Ed25519 Base64."),
	})
	.strict();

export const ModelPresetRegistryManifestSchema = z
	.object({ schemaVersion: z.literal("1.0.0"), signed: ManifestSignedSchema, signature: SignatureSchema })
	.strict();
export const ModelPresetRegistrySnapshotSchema = z
	.object({
		schemaVersion: z.literal("1.0.0"),
		registryRevision: z.number().int().positive().max(99_999_999),
		revision: RevisionSchema,
		compatibility: CompatibilitySchema,
		provenance: ProvenanceSchema,
		contents: ContentsSchema,
	})
	.strict();

const ProfileSelectorSchema = z.union([
	z.string().min(1).max(256).regex(SELECTOR_PATTERN),
	z
		.array(z.string().min(1).max(256).regex(SELECTOR_PATTERN))
		.min(1)
		.max(8)
		.refine(values => new Set(values).size === values.length, "Expected unique selectors."),
]);
const RoleBindingsSchema = z
	.object({
		default: ProfileSelectorSchema,
		executor: ProfileSelectorSchema.optional(),
		architect: ProfileSelectorSchema.optional(),
		planner: ProfileSelectorSchema.optional(),
		critic: ProfileSelectorSchema.optional(),
	})
	.strict();
const RegistryProfileSchema = z
	.object({
		id: z.string().min(1).max(128).regex(PROFILE_ID_PATTERN),
		displayName: z.string().min(1).max(160).regex(SAFE_TEXT_PATTERN),
		providerGroup: z.string().min(1).max(160).regex(SAFE_TEXT_PATTERN),
		requiredProviders: z
			.array(z.string().min(1).max(128).regex(PROFILE_ID_PATTERN))
			.max(32)
			.refine(values => new Set(values).size === values.length, "Expected unique providers."),
		alternativeProviderGroups: z
			.array(
				z
					.array(z.string().min(1).max(128).regex(PROFILE_ID_PATTERN))
					.min(2)
					.max(16)
					.refine(values => new Set(values).size === values.length, "Expected unique providers."),
			)
			.max(16)
			.optional(),
		roleBindings: RoleBindingsSchema,
	})
	.strict();
export const ModelPresetRegistryProfilesSchema = z
	.object({
		schemaVersion: z.literal("1.0.0"),
		revision: RevisionSchema,
		dynamicProviders: z
			.array(z.string().min(1).max(128).regex(PROFILE_ID_PATTERN))
			.max(128)
			.refine(values => new Set(values).size === values.length, "Expected unique dynamic providers."),
		profiles: z.array(RegistryProfileSchema).max(4096),
	})
	.strict()
	.superRefine((document, ctx) => {
		const seen = new Set<string>();
		for (const [index, profile] of document.profiles.entries()) {
			if (seen.has(profile.id))
				ctx.addIssue({ code: "custom", path: ["profiles", index, "id"], message: "Duplicate profile id." });
			seen.add(profile.id);
		}
	});

const EffortSchema = z.enum(["minimal", "low", "medium", "high", "xhigh", "max", "persistent"]);
const CostSchema = z
	.object({
		input: z.number().nonnegative().finite(),
		output: z.number().nonnegative().finite(),
		cacheRead: z.number().nonnegative().finite(),
		cacheWrite: z.number().nonnegative().finite(),
	})
	.strict();
const CompatSchema = z
	.object({
		maxTokensField: z.literal("max_tokens").optional(),
		reasoningContentField: z.literal("reasoning_content").optional(),
		thinkingFormat: z.literal("zai").optional(),
		reasoningEffortMap: z
			.object({
				minimal: EffortSchema.optional(),
				low: EffortSchema.optional(),
				medium: EffortSchema.optional(),
				high: EffortSchema.optional(),
				xhigh: EffortSchema.optional(),
				max: EffortSchema.optional(),
				persistent: EffortSchema.optional(),
			})
			.strict()
			.refine(value => Object.keys(value).length > 0, "Expected at least one reasoning effort mapping.")
			.optional(),
		requiresAssistantContentForToolCalls: z.boolean().optional(),
		requiresReasoningContentForToolCalls: z.boolean().optional(),
		supportsDeveloperRole: z.boolean().optional(),
		supportsMultipleSystemMessages: z.boolean().optional(),
		supportsReasoningEffort: z.boolean().optional(),
		supportsStore: z.boolean().optional(),
		supportsToolChoice: z.boolean().optional(),
		supportsUsageInStreaming: z.boolean().optional(),
	})
	.strict();
const ThinkingSchema = z
	.object({
		mode: z.enum(["anthropic-adaptive", "anthropic-budget-effort", "budget", "effort", "google-level"]),
		minLevel: EffortSchema.optional(),
		maxLevel: EffortSchema.optional(),
		defaultLevel: EffortSchema.optional(),
		defaultOff: z.boolean().optional(),
		supportsOff: z.boolean().optional(),
		levels: z
			.array(EffortSchema)
			.min(1)
			.max(7)
			.refine(values => new Set(values).size === values.length, "Expected unique thinking levels.")
			.optional(),
	})
	.strict()
	.superRefine((value, context) => {
		const effortOrder = ["minimal", "low", "medium", "high", "xhigh", "max", "persistent"] as const;
		const rank = (level: (typeof effortOrder)[number]): number => effortOrder.indexOf(level);
		if (value.defaultLevel !== undefined && value.defaultOff === true) {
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
		if (value.minLevel === undefined || value.maxLevel === undefined) {
			context.addIssue({ code: "custom", message: "Thinking metadata requires minLevel and maxLevel." });
		}
		if (value.minLevel !== undefined && value.maxLevel !== undefined && rank(value.minLevel) > rank(value.maxLevel)) {
			context.addIssue({ code: "custom", message: "Thinking minLevel must not exceed maxLevel." });
		}
		if (value.levels !== undefined && value.minLevel !== undefined && !value.levels.includes(value.minLevel)) {
			context.addIssue({ code: "custom", message: "Thinking levels must include minLevel." });
		}
		if (value.levels !== undefined && value.maxLevel !== undefined && !value.levels.includes(value.maxLevel)) {
			context.addIssue({ code: "custom", message: "Thinking levels must include maxLevel." });
		}
		if (value.levels !== undefined && value.minLevel !== undefined && value.maxLevel !== undefined) {
			for (const level of value.levels) {
				if (level === "persistent" && value.minLevel !== "persistent" && value.maxLevel !== "persistent") {
					continue;
				}
				if (rank(level) < rank(value.minLevel) || rank(level) > rank(value.maxLevel)) {
					context.addIssue({ code: "custom", message: "Thinking levels must stay within minLevel and maxLevel." });
				}
			}
		}
		if (
			value.defaultLevel !== undefined &&
			(value.levels !== undefined
				? !value.levels.includes(value.defaultLevel)
				: value.minLevel !== undefined &&
					value.maxLevel !== undefined &&
					(rank(value.defaultLevel) < rank(value.minLevel) || rank(value.defaultLevel) > rank(value.maxLevel)))
		) {
			context.addIssue({ code: "custom", message: "Thinking defaultLevel must be within the supported levels." });
		}
	});
const LongContextPricingSchema = z.object({ threshold: z.number().int().positive(), cost: CostSchema }).strict();
/**
 * APIs this build can dispatch. The signed schema must not use this list: signed
 * revisions outlive client releases, so a row naming an API this build removed or
 * does not know yet would otherwise fail validation and discard the whole cached
 * registry. Such rows stay inside the verified documents and are dropped only when
 * presets are projected for the runtime (`generationPresets`).
 */
const SUPPORTED_PRESET_APIS: ReadonlySet<string> = new Set(
	Object.keys({
		"anthropic-messages": true,
		"antigravity-acp": true,
		"azure-openai-responses": true,
		"bedrock-converse-stream": true,
		"cursor-agent": true,
		"devin-acp": true,
		"google-generative-ai": true,
		"google-interactions": true,
		"google-vertex": true,
		"kiro-codewhisperer-stream": true,
		"ollama-chat": true,
		"openai-codex-responses": true,
		"openai-completions": true,
		"openai-responses": true,
	} satisfies Record<KnownApi, true>),
);
const RegistryPresetSchema = z
	.object({
		id: z.string().min(1).max(192).regex(PRESET_IDENTIFIER_PATTERN),
		provider: z.string().min(1).max(192).regex(PROFILE_ID_PATTERN),
		name: z.string().min(1).max(256).regex(SAFE_TEXT_PATTERN),
		api: z.string().min(1).max(128).regex(PROFILE_ID_PATTERN),
		reasoning: z.boolean(),
		input: z
			.array(z.enum(["text", "image", "audio", "video"]))
			.min(1)
			.max(4)
			.refine(values => new Set(values).size === values.length, "Expected unique input modalities."),
		output: z
			.array(z.enum(["text", "image"]))
			.min(1)
			.max(2)
			.refine(values => new Set(values).size === values.length, "Expected unique output modalities.")
			.optional(),
		cost: CostSchema,
		contextWindow: z.number().int().positive(),
		maxTokens: z.number().int().positive(),
		compat: CompatSchema.optional(),
		thinking: ThinkingSchema.optional(),
		longContextPricing: LongContextPricingSchema.optional(),
		applyPatchToolType: z.literal("freeform").optional(),
		preferWebsockets: z.boolean().optional(),
		premiumMultiplier: z.number().nonnegative().finite().optional(),
		priority: z.number().int().nonnegative().optional(),
		contextPromotionTarget: z.string().min(3).max(256).regex(CONTEXT_PROMOTION_TARGET_PATTERN).optional(),
	})
	.strict();
export const ModelPresetRegistryPresetsSchema = z
	.object({
		schemaVersion: z.literal("1.0.0"),
		revision: RevisionSchema,
		presets: z.array(RegistryPresetSchema).max(100_000),
	})
	.strict()
	.superRefine((document, ctx) => {
		const seen = new Set<string>();
		for (const [index, preset] of document.presets.entries()) {
			const key = `${preset.provider}\u0000${preset.id}`;
			if (seen.has(key))
				ctx.addIssue({ code: "custom", path: ["presets", index], message: "Duplicate provider/model preset." });
			seen.add(key);
		}
	});

export type ModelPresetRegistryManifest = z.infer<typeof ModelPresetRegistryManifestSchema>;
export type ModelPresetRegistrySnapshot = z.infer<typeof ModelPresetRegistrySnapshotSchema>;
export type ModelPresetRegistryProfiles = z.infer<typeof ModelPresetRegistryProfilesSchema>;
export type ModelPresetRegistryPresets = z.infer<typeof ModelPresetRegistryPresetsSchema>;

type RegistryPresetEntry = ModelPresetRegistryPresets["presets"][number];

const EFFORT_RANK: Record<string, number> = Object.assign(Object.create(null), {
	minimal: 0,
	low: 1,
	medium: 2,
	high: 3,
	xhigh: 4,
	max: 5,
	persistent: 6,
});

const THINKING_MODES: ReadonlySet<string> = new Set([
	"anthropic-adaptive",
	"anthropic-budget-effort",
	"budget",
	"effort",
	"google-level",
]);

const COST_KEYS: ReadonlySet<string> = new Set(["input", "output", "cacheRead", "cacheWrite"]);
const COMPAT_KEYS: ReadonlySet<string> = new Set([
	"maxTokensField",
	"reasoningContentField",
	"thinkingFormat",
	"reasoningEffortMap",
	"requiresAssistantContentForToolCalls",
	"requiresReasoningContentForToolCalls",
	"supportsDeveloperRole",
	"supportsMultipleSystemMessages",
	"supportsReasoningEffort",
	"supportsStore",
	"supportsToolChoice",
	"supportsUsageInStreaming",
]);
const THINKING_KEYS: ReadonlySet<string> = new Set([
	"mode",
	"minLevel",
	"maxLevel",
	"defaultLevel",
	"defaultOff",
	"levels",
	"supportsOff",
]);
const LONG_CONTEXT_PRICING_KEYS: ReadonlySet<string> = new Set(["threshold", "cost"]);
const REGISTRY_PRESET_KEYS: ReadonlySet<string> = new Set([
	"id",
	"provider",
	"name",
	"api",
	"reasoning",
	"input",
	"output",
	"cost",
	"contextWindow",
	"maxTokens",
	"compat",
	"thinking",
	"longContextPricing",
	"applyPatchToolType",
	"preferWebsockets",
	"premiumMultiplier",
	"priority",
	"contextPromotionTarget",
]);
const PRESETS_DOCUMENT_KEYS: ReadonlySet<string> = new Set(["schemaVersion", "revision", "presets"]);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyAllowedKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
	const proto = Object.getPrototypeOf(value);
	if (proto === Object.prototype || proto === null) {
		const keys = Object.keys(value);
		for (let i = 0; i < keys.length; i++) {
			if (!allowed.has(keys[i]!)) return false;
		}
		return true;
	}
	for (const key in value) {
		if (!allowed.has(key)) return false;
	}
	return true;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isValidProfileId(value: unknown, maxLength: number): value is string {
	return typeof value === "string" && value.length >= 1 && value.length <= maxLength && PROFILE_ID_PATTERN.test(value);
}

function isValidPresetIdentifier(value: unknown): value is string {
	return (
		typeof value === "string" && value.length >= 1 && value.length <= 192 && PRESET_IDENTIFIER_PATTERN.test(value)
	);
}

function isValidSafeText(value: unknown, maxLength: number): value is string {
	return typeof value === "string" && value.length >= 1 && value.length <= maxLength && SAFE_TEXT_PATTERN.test(value);
}

function isValidModalities(value: unknown, allowMedia = false): boolean {
	if (!Array.isArray(value) || value.length < 1 || value.length > (allowMedia ? 4 : 2)) return false;
	for (let index = 0; index < value.length; index++) {
		if (!Object.hasOwn(value, index)) return false;
		const modality = value[index];
		if (
			modality !== "text" &&
			modality !== "image" &&
			!(allowMedia && (modality === "audio" || modality === "video"))
		)
			return false;
		if (value.indexOf(modality) !== index) return false;
	}
	return true;
}

function isValidCost(value: unknown): boolean {
	if (!isObjectRecord(value)) return false;
	if (
		!isNonNegativeFiniteNumber(value.input) ||
		!isNonNegativeFiniteNumber(value.output) ||
		!isNonNegativeFiniteNumber(value.cacheRead) ||
		!isNonNegativeFiniteNumber(value.cacheWrite)
	) {
		return false;
	}
	return hasOnlyAllowedKeys(value, COST_KEYS);
}

function isValidReasoningEffortMap(value: unknown): boolean {
	if (!isObjectRecord(value)) return false;
	const proto = Object.getPrototypeOf(value);
	let keyCount = 0;
	if (proto === Object.prototype || proto === null) {
		const keys = Object.keys(value);
		keyCount = keys.length;
		for (let i = 0; i < keyCount; i++) {
			const key = keys[i]!;
			if (EFFORT_RANK[key] === undefined) return false;
			const entry = value[key];
			if (entry !== undefined && (typeof entry !== "string" || EFFORT_RANK[entry] === undefined)) return false;
		}
	} else {
		for (const key in value) {
			if (EFFORT_RANK[key] === undefined) return false;
			const entry = value[key];
			if (entry !== undefined && (typeof entry !== "string" || EFFORT_RANK[entry] === undefined)) return false;
			keyCount += 1;
		}
	}
	return keyCount > 0;
}

function isValidCompat(value: unknown): boolean {
	if (!isObjectRecord(value)) return false;
	if (!hasOnlyAllowedKeys(value, COMPAT_KEYS)) return false;
	if (value.maxTokensField !== undefined && value.maxTokensField !== "max_tokens") return false;
	if (value.reasoningContentField !== undefined && value.reasoningContentField !== "reasoning_content") return false;
	if (value.thinkingFormat !== undefined && value.thinkingFormat !== "zai") return false;
	if (value.reasoningEffortMap !== undefined && !isValidReasoningEffortMap(value.reasoningEffortMap)) return false;
	if (
		value.requiresAssistantContentForToolCalls !== undefined &&
		typeof value.requiresAssistantContentForToolCalls !== "boolean"
	)
		return false;
	if (
		value.requiresReasoningContentForToolCalls !== undefined &&
		typeof value.requiresReasoningContentForToolCalls !== "boolean"
	)
		return false;
	if (value.supportsDeveloperRole !== undefined && typeof value.supportsDeveloperRole !== "boolean") return false;
	if (value.supportsMultipleSystemMessages !== undefined && typeof value.supportsMultipleSystemMessages !== "boolean")
		return false;
	if (value.supportsReasoningEffort !== undefined && typeof value.supportsReasoningEffort !== "boolean") return false;
	if (value.supportsStore !== undefined && typeof value.supportsStore !== "boolean") return false;
	if (value.supportsToolChoice !== undefined && typeof value.supportsToolChoice !== "boolean") return false;
	if (value.supportsUsageInStreaming !== undefined && typeof value.supportsUsageInStreaming !== "boolean")
		return false;
	return true;
}

function isValidThinking(value: unknown, allowLegacyContradictoryOffDefault = false): boolean {
	if (!isObjectRecord(value)) return false;
	if (!hasOnlyAllowedKeys(value, THINKING_KEYS)) return false;
	const mode = value.mode;
	if (typeof mode !== "string" || !THINKING_MODES.has(mode)) return false;
	if (value.supportsOff !== undefined && typeof value.supportsOff !== "boolean") return false;
	if (value.defaultOff !== undefined && typeof value.defaultOff !== "boolean") return false;
	const minLevel = value.minLevel;
	const maxLevel = value.maxLevel;
	if (typeof minLevel !== "string" || typeof maxLevel !== "string") return false;
	const minRank = EFFORT_RANK[minLevel];
	const maxRank = EFFORT_RANK[maxLevel];
	if (minRank === undefined || maxRank === undefined || minRank > maxRank) return false;
	const defaultLevel = value.defaultLevel;
	if (
		value.defaultOff === true &&
		(defaultLevel !== undefined || (!allowLegacyContradictoryOffDefault && value.supportsOff === false))
	)
		return false;
	let defaultRank: number | undefined;
	if (defaultLevel !== undefined) {
		if (typeof defaultLevel !== "string") return false;
		defaultRank = EFFORT_RANK[defaultLevel];
		if (defaultRank === undefined) return false;
	}
	const levels = value.levels;
	if (levels !== undefined) {
		if (!Array.isArray(levels) || levels.length < 1 || levels.length > 7) return false;
		let seenMask = 0;
		for (let i = 0; i < levels.length; i++) {
			if (!Object.hasOwn(levels, i)) return false;
			const level = levels[i];
			if (typeof level !== "string") return false;
			const rank = EFFORT_RANK[level];
			if (rank === undefined) return false;
			if (level !== "persistent" || minLevel === "persistent" || maxLevel === "persistent") {
				if (rank < minRank || rank > maxRank) return false;
			}
			const bit = 1 << rank;
			if ((seenMask & bit) !== 0) return false;
			seenMask |= bit;
		}
		if ((seenMask & (1 << minRank)) === 0 || (seenMask & (1 << maxRank)) === 0) return false;
		if (defaultRank !== undefined && (seenMask & (1 << defaultRank)) === 0) return false;
	} else if (defaultRank !== undefined && (defaultRank < minRank || defaultRank > maxRank)) {
		return false;
	}
	return true;
}

function isValidLongContextPricing(value: unknown): boolean {
	if (!isObjectRecord(value)) return false;
	if (!isPositiveSafeInt(value.threshold) || !isValidCost(value.cost)) return false;
	return hasOnlyAllowedKeys(value, LONG_CONTEXT_PRICING_KEYS);
}

function isValidRegistryPreset(
	value: unknown,
	allowLegacyContradictoryOffDefault = false,
): value is RegistryPresetEntry {
	if (!isObjectRecord(value)) return false;
	if (
		!isValidPresetIdentifier(value.id) ||
		!isValidProfileId(value.provider, 192) ||
		!isValidSafeText(value.name, 256) ||
		!isValidProfileId(value.api, 128) ||
		typeof value.reasoning !== "boolean" ||
		!isValidModalities(value.input, true) ||
		!isValidCost(value.cost) ||
		!isPositiveSafeInt(value.contextWindow) ||
		!isPositiveSafeInt(value.maxTokens)
	) {
		return false;
	}
	if (value.output !== undefined && !isValidModalities(value.output)) return false;
	if (value.compat !== undefined && !isValidCompat(value.compat)) return false;
	if (value.thinking !== undefined && !isValidThinking(value.thinking, allowLegacyContradictoryOffDefault))
		return false;
	if (value.longContextPricing !== undefined && !isValidLongContextPricing(value.longContextPricing)) return false;
	if (value.applyPatchToolType !== undefined && value.applyPatchToolType !== "freeform") return false;
	if (value.preferWebsockets !== undefined && typeof value.preferWebsockets !== "boolean") return false;
	if (value.premiumMultiplier !== undefined && !isNonNegativeFiniteNumber(value.premiumMultiplier)) return false;
	if (
		value.priority !== undefined &&
		(typeof value.priority !== "number" || !Number.isSafeInteger(value.priority) || value.priority < 0)
	) {
		return false;
	}
	if (
		value.contextPromotionTarget !== undefined &&
		(typeof value.contextPromotionTarget !== "string" ||
			value.contextPromotionTarget.length < 3 ||
			value.contextPromotionTarget.length > 256 ||
			!CONTEXT_PROMOTION_TARGET_PATTERN.test(value.contextPromotionTarget))
	) {
		return false;
	}
	return hasOnlyAllowedKeys(value, REGISTRY_PRESET_KEYS);
}

/**
 * Exact-parity handwritten validator for `z.array(RegistryPresetSchema).max(100_000)`.
 * Used on hot cache/document load paths to avoid per-row Zod object parsing over
 * thousands of presets while enforcing identical strictness and bounds.
 */
export function validateRegistryPresetArray(
	value: unknown,
	allowLegacyContradictoryOffDefault = false,
): RegistryPresetEntry[] | undefined {
	if (!Array.isArray(value) || value.length > 100_000) return undefined;
	for (let i = 0; i < value.length; i++) {
		if (!Object.hasOwn(value, i) || !isValidRegistryPreset(value[i], allowLegacyContradictoryOffDefault))
			return undefined;
	}
	return value as RegistryPresetEntry[];
}

/**
 * Exact-parity handwritten validator for `ModelPresetRegistryPresetsSchema`.
 */
export function validateModelPresetRegistryPresets(
	value: unknown,
	allowLegacyContradictoryOffDefault = false,
): ModelPresetRegistryPresets | undefined {
	if (!isObjectRecord(value)) return undefined;
	if (value.schemaVersion !== "1.0.0") return undefined;
	if (typeof value.revision !== "string" || !REVISION_PATTERN.test(value.revision)) return undefined;
	const presets = value.presets;
	if (!Array.isArray(presets) || presets.length > 100_000) return undefined;
	if (!hasOnlyAllowedKeys(value, PRESETS_DOCUMENT_KEYS)) return undefined;
	const seen = new Set<string>();
	for (let i = 0; i < presets.length; i++) {
		if (!Object.hasOwn(presets, i)) return undefined;
		const preset = presets[i];
		if (!isValidRegistryPreset(preset, allowLegacyContradictoryOffDefault)) return undefined;
		const key = `${preset.provider}\u0000${preset.id}`;
		if (seen.has(key)) return undefined;
		seen.add(key);
	}
	return value as ModelPresetRegistryPresets;
}

type AcceptedGeneration = {
	manifest: ModelPresetRegistryManifest;
	snapshot: ModelPresetRegistrySnapshot;
	profiles: ModelPresetRegistryProfiles;
	presets: ModelPresetRegistryPresets;
	manifestSha256: string;
	acceptedAt: string;
	etag?: string;
	/** Complete normalized manifest URL used to scope the validator token. */
	manifestUrl?: string;
	/** @deprecated Kept only to read pre-URL-scoped cache rows; never used for ETag reuse. */
	manifestOrigin?: string;
	retainedProfiles: ModelPresetRegistryProfiles["profiles"];
	retainedPresets: ModelPresetRegistryPresets["presets"];
	retainedDynamicProviders: string[];
	retainedFromRevision?: number;
	revoked?: boolean;
};

type RegistryState = {
	version: 1;
	activeRevision?: number;
	highestSeenRevision?: number;
	highestSeenManifestSha256?: string;
	/** Signed proof only, never a selectable generation. Used after an offline legacy migration. */
	legacyCheckpointManifest?: ModelPresetRegistryManifest;
	history: AcceptedGeneration[];
	lastCheckedAt?: string;
	lastError?: string;
};

type RegistryControl = { version: 1; disabled: boolean; pinnedRevision?: number };

/**
 * Cached generations parsed only by the upgrade-recovery reader because a preset
 * uses the pre-release contradictory Off default. They can contribute a verified
 * anti-rollback checkpoint but must never be served or persisted as accepted history.
 */
const legacyPresetGenerations = new WeakSet<AcceptedGeneration>();

export interface ModelPresetRegistryDependencies {
	agentDir?: string;
	manifestUrl?: string;
	fetch?: typeof fetch;
	now?: () => Date;
	timeoutMs?: number;
	maxManifestBytes?: number;
	maxSnapshotBytes?: number;
	maxProfilesBytes?: number;
	maxPresetsBytes?: number;
	maxStateBytes?: number;
	automaticRefresh?: boolean;
	startupDelayMs?: number;
	refreshIntervalMs?: number;
	knownManifestSha256?: string;
	initialAcceptedRegistry?: AcceptedModelPresetRegistry;
	/** Optional owner object whose GC automatically cancels background refresh timers and listeners. */
	owner?: object;
}

export interface AcceptedModelPresetRegistry {
	profiles: Map<string, ModelProfileDefinition>;
	presets: Model<Api>[];
	dynamicProviders: string[];
	revision?: number;
	revisionId?: string;
	manifestSha256?: string;
	keyId?: string;
	sourceRevision?: string;
	retainedProfiles: string[];
	retainedPresets: string[];
	error?: string;
	disabled: boolean;
	pinnedRevision?: number;
}

export type ModelPresetRegistryRefreshResult =
	| {
			status: "updated";
			revision: number;
			revisionId: string;
			manifestSha256: string;
			retainedProfiles: string[];
			retainedPresets: string[];
	  }
	| { status: "not_modified"; revision?: number }
	| { status: "disabled"; revision?: number };

export interface ModelPresetRegistryStatus {
	contractVersion: string;
	source: "embedded" | "registry";
	cacheHealth: "empty" | "valid" | "corrupt";
	activeRevision?: number;
	activeRevisionId?: string;
	highestSeenRevision?: number;
	manifestSha256?: string;
	snapshotSha256?: string;
	profilesSha256?: string;
	presetsSha256?: string;
	keyId?: string;
	sourceRevision?: string;
	acceptedAt?: string;
	publishedAt?: string;
	lastCheckedAt?: string;
	lastError?: string;
	disabled: boolean;
	pinnedRevision?: number;
	retainedProfiles: string[];
	retainedPresets: string[];
	historyRevisions: number[];
	profileCount: number;
	presetCount: number;
}

function registryPaths(agentDir: string) {
	const root = path.join(agentDir, "model-presets");
	return {
		root,
		state: path.join(root, "state.json"),
		backup: path.join(root, "state.backup.json"),
		failure: path.join(root, "failure.json"),
		control: path.join(root, "control.json"),
		transaction: path.join(root, "transaction"),
	};
}

type RegistryStatePaths = { state: string; backup: string };

/**
 * Move registry state copies that cannot be read at all out of the way so a refresh
 * can start over like a first run. Only applies when no copy parses: a parseable copy
 * may carry an anti-rollback floor, so its presence keeps recovery fail-closed. The
 * unreadable files are renamed, never deleted.
 */
async function quarantineUnreadableStateCopies(paths: RegistryStatePaths, now: Date): Promise<boolean> {
	const copies = [paths.state, paths.backup].map(file => ({ file, parsed: readParsedStateSync(file) }));
	const present = copies.filter(copy => copy.parsed.present);
	if (present.length === 0 || present.some(copy => copy.parsed.error === undefined)) return false;
	const suffix = `.unreadable-${now.toISOString().replace(/[:.]/g, "-")}`;
	for (const copy of present) {
		await fs.rename(copy.file, `${copy.file}${suffix}`);
		logger.warn("Quarantined unreadable model preset registry state", { file: `${copy.file}${suffix}` });
	}
	return true;
}

async function writeRegistryState(
	paths: RegistryStatePaths,
	state: RegistryState,
	canWrite: () => boolean = () => true,
): Promise<void> {
	// Publish the backup before replacing the primary. If the process stops in
	// the replacement window, recovery can still combine the old primary's
	// active intent with the newer backup's anti-rollback floor.
	if (!canWrite()) return;
	const bytes = Buffer.from(`${JSON.stringify(state)}\n`, "utf8");
	if (bytes.byteLength > MODEL_PRESET_REGISTRY_MAX_STATE_BYTES)
		throw new Error("Registry cache state exceeds its durable size limit.");
	await writeAtomicBytes(paths.backup, bytes);
	if (!canWrite()) return;
	await writeAtomicBytes(paths.state, bytes);
	const contentSha256 = sha256(bytes);
	const cachedState = freezeParsedRegistryState({ ...state, history: [...state.history] });
	for (let index = 0; index < cachedState.history.length; index++) {
		const generation = cachedState.history[index]!;
		if (!generationSourceBytes.has(generation)) {
			generationSourceBytes.set(generation, { bytes, contentSha256, index });
		}
	}
	lruSet(parsedStateCache, contentSha256, cachedState);
}

function safeError(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	if (!/^(?:Registry|Cached registry|Cannot pin|Cannot rollback|The preset registry)/.test(raw))
		return "Registry refresh failed.";
	const redacted = raw
		.replace(/https?:\/\/[^\s]+/gi, "<registry-url>")
		.replace(/(api[_-]?key|token|secret|authorization|cookie)\s*[:=]\s*[^\s,;]+/gi, "$1=<redacted>")
		.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
		.trim();
	if (Buffer.byteLength(redacted) <= MODEL_PRESET_REGISTRY_MAX_ERROR_BYTES) return redacted;
	let end = redacted.length;
	while (end > 0 && Buffer.byteLength(redacted.slice(0, end)) > MODEL_PRESET_REGISTRY_MAX_ERROR_BYTES) end--;
	return redacted.slice(0, end);
}

const SAFE_REGISTRY_URL_RE = /https?:\/\//i;
const SAFE_REGISTRY_SECRET_RE =
	/(?:^|[^a-z])(sk-[A-Za-z0-9_-]{12,}|gh[opusr]_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+)/i;
const SAFE_REGISTRY_UNSAFE_FIELD_RE =
	/^(?:headers?|api[_-]?key|base[_-]?url|secret|password|command|script|extraBody)$/i;

function formatSafeRegistryLocation(base: string, segments: readonly (string | number)[]): string {
	let out = base;
	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i]!;
		out += typeof seg === "number" ? `[${seg}]` : `.${seg}`;
	}
	return out;
}

function assertSafeRegistryDocumentWalk(
	value: unknown,
	base: string,
	segments: (string | number)[],
	allowManifestSignatureValue: boolean,
): void {
	if (typeof value === "string") {
		if (value.includes("://") && SAFE_REGISTRY_URL_RE.test(value) && value !== SOURCE_REPOSITORY) {
			throw new Error(`Registry document contains an unsafe URL at ${formatSafeRegistryLocation(base, segments)}.`);
		}
		const isManifestSignatureValue =
			allowManifestSignatureValue && segments.length === 2 && segments[0] === "signature" && segments[1] === "value";
		if (!isManifestSignatureValue && value.length >= 8 && SAFE_REGISTRY_SECRET_RE.test(value)) {
			throw new Error(
				`Registry document contains possible secret material at ${formatSafeRegistryLocation(base, segments)}.`,
			);
		}
		return;
	}
	if (!value || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index++) {
			segments.push(index);
			assertSafeRegistryDocumentWalk(value[index], base, segments, allowManifestSignatureValue);
			segments.pop();
		}
		return;
	}
	const record = value as Record<string, unknown>;
	for (const key in record) {
		if (!Object.hasOwn(record, key)) continue;
		if (SAFE_REGISTRY_UNSAFE_FIELD_RE.test(key)) {
			segments.push(key);
			throw new Error(`Registry document contains unsafe field ${formatSafeRegistryLocation(base, segments)}.`);
		}
		segments.push(key);
		assertSafeRegistryDocumentWalk(record[key], base, segments, allowManifestSignatureValue);
		segments.pop();
	}
}

function assertSafeRegistryDocument(value: unknown, location = "$"): void {
	assertSafeRegistryDocumentWalk(value, location, [], false);
}

/**
 * A manifest's own Ed25519 signature is random base64 that can resemble a secret
 * by chance; it is validated as canonical 64-byte base64 and verified separately.
 */
function assertSafeRegistryManifest(manifest: unknown, location = "$"): void {
	assertSafeRegistryDocumentWalk(manifest, location, [], true);
}

/**
 * Confusable folding is a pure string function evaluated once per identity per
 * document, and startup validates the same catalog identities repeatedly. The
 * bounded memo keeps the fold cost proportional to the distinct identity count
 * instead of the number of validation passes.
 */
const identitySkeletonCache = new Map<string, string>();

function identitySkeleton(value: string): string {
	const cached = identitySkeletonCache.get(value);
	if (cached !== undefined) return cached;
	const skeleton = [...value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()]
		.map(character => IDENTITY_HOMOGLYPHS.get(character) ?? character)
		.join("");
	if (identitySkeletonCache.size >= MODEL_PRESET_REGISTRY_IDENTITY_SKELETON_CACHE_MAX) identitySkeletonCache.clear();
	identitySkeletonCache.set(value, skeleton);
	return skeleton;
}

function assertUniqueRegistryNames(values: readonly string[], label: string): void {
	const exact = new Set<string>();
	const folded = new Map<string, string>();
	for (const value of values) {
		if (exact.has(value)) throw new Error(`Registry document contains duplicate ${label}.`);
		exact.add(value);
		const skeleton = identitySkeleton(value);
		const previous = folded.get(skeleton);
		if (previous && previous !== value) throw new Error(`Registry document contains confusable ${label}.`);
		folded.set(skeleton, value);
		if (RESERVED_IDENTITY_PREFIXES.some(prefix => value.toLowerCase().startsWith(prefix)))
			throw new Error(`Registry document uses a reserved ${label} namespace.`);
	}
}

function assertRegistryIdentityPolicy(value: unknown): void {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const document = value as Record<string, unknown>;
	if (Array.isArray(document.profiles)) {
		assertUniqueRegistryNames(
			document.profiles.map(profile => String((profile as { id?: unknown }).id ?? "")),
			"profile id",
		);
	}
	if (Array.isArray(document.dynamicProviders))
		assertUniqueRegistryNames(document.dynamicProviders.map(String), "dynamic provider id");
	if (Array.isArray(document.presets)) {
		assertUniqueRegistryNames(
			document.presets.map(preset => {
				const record = preset as { provider?: unknown; id?: unknown };
				return `${String(record.provider ?? "")}/${String(record.id ?? "")}`;
			}),
			"preset selector",
		);
	}
}

function assertCanonicalUnicode(value: string): void {
	// Native well-formedness check first; the scan below only runs to name the
	// offending surrogate when the string is malformed.
	if (value.isWellFormed()) return;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff)
				throw new TypeError("Canonical JSON rejects lone high surrogates.");
			index++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			throw new TypeError("Canonical JSON rejects lone low surrogates.");
		}
	}
}

/** Characters JSON.stringify escapes in strings (lone surrogates are rejected earlier). */
const JSON_STRING_ESCAPES = /["\\\u0000-\u001f]/;

/**
 * Quote a string exactly as JSON.stringify does. Registry documents are almost
 * entirely plain ASCII identifiers, so skipping the per-call JSON.stringify for
 * strings with nothing to escape removes most of the serializer's cost.
 */
function quoteCanonicalString(value: string): string {
	return JSON_STRING_ESCAPES.test(value) ? JSON.stringify(value) : `"${value}"`;
}

class CanonicalOrderedObject {
	constructor(
		readonly keys: string[],
		readonly values: unknown[],
	) {}
}

interface CanonicalNormalizeState {
	needsManualEmit: boolean;
}

function sortKeysInPlace(keys: string[]): void {
	const len = keys.length;
	if (len <= 1) return;
	if (len <= 24) {
		for (let i = 1; i < len; i++) {
			const current = keys[i]!;
			let j = i - 1;
			if (keys[j]! <= current) continue;
			while (j >= 0 && keys[j]! > current) {
				keys[j + 1] = keys[j]!;
				j--;
			}
			keys[j + 1] = current;
		}
		return;
	}
	keys.sort();
}

function normalizeForNativeCanonicalJson(value: unknown, stack: Set<object>, state: CanonicalNormalizeState): unknown {
	if (value === null) return null;
	switch (typeof value) {
		case "string":
			if (!value.isWellFormed()) assertCanonicalUnicode(value);
			return value;
		case "number":
			if (!Number.isFinite(value)) throw new TypeError("Canonical JSON rejects non-finite numbers.");
			return value;
		case "boolean":
			return value;
		case "object":
			break;
		default:
			throw new TypeError(`Canonical JSON rejects ${typeof value}.`);
	}
	const obj = value as object;
	if (stack.size > 0 && stack.has(obj)) throw new TypeError("Canonical JSON rejects cycles.");
	let pushed = false;
	if (Array.isArray(obj)) {
		const out: unknown[] = [];
		for (let index = 0; index < obj.length; index++) {
			if (!Object.hasOwn(obj, index)) throw new TypeError("Canonical JSON rejects sparse arrays.");
			const elem = obj[index];
			if (elem === null) {
				out.push(null);
			} else if (typeof elem === "string") {
				if (!elem.isWellFormed()) assertCanonicalUnicode(elem);
				out.push(elem);
			} else if (typeof elem === "number") {
				if (!Number.isFinite(elem)) throw new TypeError("Canonical JSON rejects non-finite numbers.");
				out.push(elem);
			} else if (typeof elem === "boolean") {
				out.push(elem);
			} else if (typeof elem === "object") {
				if (!pushed) {
					stack.add(obj);
					pushed = true;
				}
				out.push(normalizeForNativeCanonicalJson(elem, stack, state));
			} else {
				throw new TypeError(`Canonical JSON rejects ${typeof elem}.`);
			}
		}
		if (pushed) stack.delete(obj);
		return out;
	}
	const proto = Object.getPrototypeOf(obj);
	if (proto !== Object.prototype && proto !== null) throw new TypeError("Canonical JSON accepts plain objects only.");
	const record = obj as Record<string, unknown>;
	const keys = Object.keys(record);
	const len = keys.length;
	let sorted = true;
	let needsOrderedObject = false;
	for (let i = 0; i < len; i++) {
		const key = keys[i]!;
		if (key === "__proto__" || key === "toJSON") {
			needsOrderedObject = true;
		} else if (len > 1 && key.length > 0) {
			const firstCode = key.charCodeAt(0);
			if (firstCode >= 0x30 && firstCode <= 0x39) needsOrderedObject = true;
		}
		if (i > 0 && keys[i - 1]! > key) sorted = false;
	}
	if (!sorted) sortKeysInPlace(keys);
	// ES2015 OwnPropertyKeys orders array-index keys numerically ahead of other keys,
	// and plain `{}` treats `__proto__` as a prototype setter while JSON.stringify inspects `toJSON`.
	// Preserve exact sorted key/value pairs without ever re-evaluating getters via a root fallback.
	if (needsOrderedObject) {
		state.needsManualEmit = true;
		const values = new Array<unknown>(len);
		for (let i = 0; i < len; i++) {
			const key = keys[i]!;
			if (!key.isWellFormed()) assertCanonicalUnicode(key);
			const entry = record[key];
			if (entry === null) {
				values[i] = null;
			} else if (typeof entry === "string") {
				if (!entry.isWellFormed()) assertCanonicalUnicode(entry);
				values[i] = entry;
			} else if (typeof entry === "number") {
				if (!Number.isFinite(entry)) throw new TypeError("Canonical JSON rejects non-finite numbers.");
				values[i] = entry;
			} else if (typeof entry === "boolean") {
				values[i] = entry;
			} else if (typeof entry === "object") {
				if (!pushed) {
					stack.add(obj);
					pushed = true;
				}
				values[i] = normalizeForNativeCanonicalJson(entry, stack, state);
			} else {
				throw new TypeError(`Canonical JSON rejects ${typeof entry}.`);
			}
		}
		if (pushed) stack.delete(obj);
		return new CanonicalOrderedObject(keys, values);
	}
	const out: Record<string, unknown> = {};
	for (let i = 0; i < len; i++) {
		const key = keys[i]!;
		if (!key.isWellFormed()) assertCanonicalUnicode(key);
		const entry = record[key];
		if (entry === null) {
			out[key] = null;
		} else if (typeof entry === "string") {
			if (!entry.isWellFormed()) assertCanonicalUnicode(entry);
			out[key] = entry;
		} else if (typeof entry === "number") {
			if (!Number.isFinite(entry)) throw new TypeError("Canonical JSON rejects non-finite numbers.");
			out[key] = entry;
		} else if (typeof entry === "boolean") {
			out[key] = entry;
		} else if (typeof entry === "object") {
			if (!pushed) {
				stack.add(obj);
				pushed = true;
			}
			out[key] = normalizeForNativeCanonicalJson(entry, stack, state);
		} else {
			throw new TypeError(`Canonical JSON rejects ${typeof entry}.`);
		}
	}
	if (pushed) stack.delete(obj);
	return out;
}

function emitNormalizedCanonicalJson(value: unknown): string {
	if (value === null) return "null";
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") return JSON.stringify(Object.is(value, -0) ? 0 : value);
	if (typeof value === "string") return quoteCanonicalString(value);
	if (Array.isArray(value)) {
		const entries = new Array<string>(value.length);
		for (let i = 0; i < value.length; i++) {
			entries[i] = emitNormalizedCanonicalJson(value[i]);
		}
		return `[${entries.join(",")}]`;
	}
	if (value instanceof CanonicalOrderedObject) {
		const { keys, values } = value;
		const entries = new Array<string>(keys.length);
		for (let i = 0; i < keys.length; i++) {
			entries[i] = `${quoteCanonicalString(keys[i]!)}:${emitNormalizedCanonicalJson(values[i])}`;
		}
		return `{${entries.join(",")}}`;
	}
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record);
	const entries = new Array<string>(keys.length);
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i]!;
		entries[i] = `${quoteCanonicalString(key)}:${emitNormalizedCanonicalJson(record[key])}`;
	}
	return `{${entries.join(",")}}`;
}

function normalizePlainForCanonicalJson(value: unknown, stack: Set<object>, state: CanonicalNormalizeState): unknown {
	if (value === null) return null;
	switch (typeof value) {
		case "string":
			if (!value.isWellFormed()) assertCanonicalUnicode(value);
			return value;
		case "number":
			if (!Number.isFinite(value)) throw new TypeError("Canonical JSON rejects non-finite numbers.");
			return value;
		case "boolean":
			return value;
		case "object":
			break;
		default:
			throw new TypeError(`Canonical JSON rejects ${typeof value}.`);
	}
	const obj = value as object;
	if (stack.size > 0 && stack.has(obj)) throw new TypeError("Canonical JSON rejects cycles.");
	let pushed = false;
	if (Array.isArray(obj)) {
		const len = obj.length;
		let out: unknown[] | undefined;
		for (let index = 0; index < len; index++) {
			if (!Object.hasOwn(obj, index)) throw new TypeError("Canonical JSON rejects sparse arrays.");
			const elem = obj[index];
			let normalizedElem: unknown = elem;
			if (elem === null || typeof elem === "boolean") {
				// already canonical
			} else if (typeof elem === "string") {
				if (!elem.isWellFormed()) assertCanonicalUnicode(elem);
			} else if (typeof elem === "number") {
				if (!Number.isFinite(elem)) throw new TypeError("Canonical JSON rejects non-finite numbers.");
			} else if (typeof elem === "object") {
				if (!pushed) {
					stack.add(obj);
					pushed = true;
				}
				normalizedElem = normalizePlainForCanonicalJson(elem, stack, state);
			} else {
				throw new TypeError(`Canonical JSON rejects ${typeof elem}.`);
			}
			if (out !== undefined) {
				out[index] = normalizedElem;
			} else if (normalizedElem !== elem) {
				out = obj.slice();
				out[index] = normalizedElem;
			}
		}
		if (pushed) stack.delete(obj);
		return out ?? obj;
	}
	const proto = Object.getPrototypeOf(obj);
	if (proto !== Object.prototype && proto !== null) throw new TypeError("Canonical JSON accepts plain objects only.");
	const record = obj as Record<string, unknown>;
	const keys = Object.keys(record);
	const len = keys.length;
	let sorted = true;
	let needsOrderedObject = false;
	for (let i = 0; i < len; i++) {
		const key = keys[i]!;
		if (key === "__proto__" || key === "toJSON") {
			needsOrderedObject = true;
		} else if (len > 1 && key.length > 0) {
			const firstCode = key.charCodeAt(0);
			if (firstCode >= 0x30 && firstCode <= 0x39) needsOrderedObject = true;
		}
		if (i > 0 && keys[i - 1]! > key) sorted = false;
	}
	if (!sorted) sortKeysInPlace(keys);
	if (needsOrderedObject) {
		state.needsManualEmit = true;
		const values = new Array<unknown>(len);
		for (let i = 0; i < len; i++) {
			const key = keys[i]!;
			if (!key.isWellFormed()) assertCanonicalUnicode(key);
			const entry = record[key];
			if (entry === null || typeof entry === "boolean") {
				values[i] = entry;
			} else if (typeof entry === "string") {
				if (!entry.isWellFormed()) assertCanonicalUnicode(entry);
				values[i] = entry;
			} else if (typeof entry === "number") {
				if (!Number.isFinite(entry)) throw new TypeError("Canonical JSON rejects non-finite numbers.");
				values[i] = entry;
			} else if (typeof entry === "object") {
				if (!pushed) {
					stack.add(obj);
					pushed = true;
				}
				values[i] = normalizePlainForCanonicalJson(entry, stack, state);
			} else {
				throw new TypeError(`Canonical JSON rejects ${typeof entry}.`);
			}
		}
		if (pushed) stack.delete(obj);
		return new CanonicalOrderedObject(keys, values);
	}
	let out: Record<string, unknown> | undefined = sorted ? undefined : {};
	for (let i = 0; i < len; i++) {
		const key = keys[i]!;
		if (!key.isWellFormed()) assertCanonicalUnicode(key);
		const entry = record[key];
		let normalizedEntry: unknown = entry;
		if (entry === null || typeof entry === "boolean") {
			// already canonical
		} else if (typeof entry === "string") {
			if (!entry.isWellFormed()) assertCanonicalUnicode(entry);
		} else if (typeof entry === "number") {
			if (!Number.isFinite(entry)) throw new TypeError("Canonical JSON rejects non-finite numbers.");
		} else if (typeof entry === "object") {
			if (!pushed) {
				stack.add(obj);
				pushed = true;
			}
			normalizedEntry = normalizePlainForCanonicalJson(entry, stack, state);
		} else {
			throw new TypeError(`Canonical JSON rejects ${typeof entry}.`);
		}
		if (out !== undefined) {
			out[key] = normalizedEntry;
		} else if (normalizedEntry !== entry) {
			out = {};
			for (let j = 0; j < i; j++) {
				const prevKey = keys[j]!;
				out[prevKey] = record[prevKey];
			}
			out[key] = normalizedEntry;
		}
	}
	if (pushed) stack.delete(obj);
	return out ?? obj;
}

/**
 * Fast canonical JSON serializer for already schema-parsed plain JSON documents
 * (guaranteed getter-free). Avoids cloning subtrees whose keys are already in
 * canonical order, while preserving exact byte parity with
 * {@link canonicalModelPresetRegistryJson}.
 */
function canonicalParsedDocumentJson(value: unknown): string {
	const state: CanonicalNormalizeState = { needsManualEmit: false };
	const normalized = normalizePlainForCanonicalJson(value, new Set(), state);
	if (!state.needsManualEmit && !("toJSON" in Object.prototype) && !("toJSON" in Array.prototype)) {
		return JSON.stringify(normalized);
	}
	return emitNormalizedCanonicalJson(normalized);
}

export function canonicalModelPresetRegistryJson(value: unknown): string {
	const state: CanonicalNormalizeState = { needsManualEmit: false };
	const normalized = normalizeForNativeCanonicalJson(value, new Set(), state);
	if (!state.needsManualEmit && !("toJSON" in Object.prototype) && !("toJSON" in Array.prototype)) {
		return JSON.stringify(normalized);
	}
	return emitNormalizedCanonicalJson(normalized);
}

function sha256(bytes: Uint8Array | string): string {
	return crypto.createHash("sha256").update(bytes).digest("hex");
}

function serializedJsonByteLength(value: unknown): number {
	return Buffer.byteLength(`${JSON.stringify(value)}\n`, "utf8");
}

function parseCanonicalDocument<T>(
	bytes: Uint8Array,
	description: string,
	schema: z.ZodType<T>,
	options: { allowManifestSignatureValue?: boolean } = {},
): T {
	let text: string;
	let value: unknown;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		value = JSON.parse(text);
	} catch {
		throw new Error(`${description} is not valid UTF-8 JSON.`);
	}
	let data: T;
	if (schema === (ModelPresetRegistryPresetsSchema as unknown as z.ZodType<T>)) {
		const fast = validateModelPresetRegistryPresets(value);
		if (fast === undefined) {
			const checked = schema.safeParse(value);
			const message = !checked.success ? (checked.error.issues[0]?.message ?? "invalid") : "invalid";
			throw new Error(`${description} schema rejected: ${message}.`);
		}
		data = fast as unknown as T;
	} else {
		const checked = schema.safeParse(value);
		if (!checked.success)
			throw new Error(`${description} schema rejected: ${checked.error.issues[0]?.message ?? "invalid"}.`);
		data = checked.data;
	}
	if (options.allowManifestSignatureValue === true) assertSafeRegistryManifest(data);
	else assertSafeRegistryDocument(data);
	assertRegistryIdentityPolicy(data);
	if (text !== canonicalModelPresetRegistryJson(data)) throw new Error(`${description} is not canonical JSON.`);
	return data;
}

function compareSemver(left: string, right: string): number {
	const a = left.split(".").map(Number);
	const b = right.split(".").map(Number);
	for (let index = 0; index < 3; index++) {
		if (a[index] !== b[index]) return (a[index] ?? 0) - (b[index] ?? 0);
	}
	return 0;
}

function assertCompatible(compatibility: z.infer<typeof CompatibilitySchema>): void {
	const { minVersion, maxVersion } = compatibility.consumerContract;
	if (compareSemver(minVersion, maxVersion) > 0) throw new Error("Registry compatibility bounds are inverted.");
	if (
		compareSemver(MODEL_PRESET_REGISTRY_CONTRACT_VERSION, minVersion) < 0 ||
		compareSemver(MODEL_PRESET_REGISTRY_CONTRACT_VERSION, maxVersion) > 0
	)
		throw new Error("Registry manifest is incompatible with this GJC preset contract.");
}

function verifyManifest(
	manifest: ModelPresetRegistryManifest,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
	allowRevoked = false,
	signedCanonicalJson?: string,
): void {
	assertCompatible(manifest.signed.compatibility);
	if (manifest.signed.revision !== String(manifest.signed.registryRevision).padStart(8, "0"))
		throw new Error("Registry revision identity is inconsistent.");
	const key = trustedKeys.get(manifest.signature.keyId);
	if (!key || key.keyId !== manifest.signature.keyId)
		throw new Error(`Registry signature key id is not trusted: ${manifest.signature.keyId}.`);
	const publishedAt = Date.parse(manifest.signed.publishedAt);
	if (!Number.isFinite(publishedAt) || publishedAt < Date.parse(key.validFrom))
		throw new Error("Registry manifest predates its signing key validity.");
	if (key.revokedAt && !allowRevoked) throw new Error("Registry manifest signing key is revoked.");
	const signature = decodeCanonicalEd25519Signature(manifest.signature.value);
	const payload = signedCanonicalJson ?? canonicalModelPresetRegistryJson(manifest.signed);
	if (!crypto.verify(null, Buffer.from(payload), key.publicKeyPem, signature))
		throw new Error("Registry manifest signature verification failed.");
}

function assertDescriptorRevision(descriptor: z.infer<typeof DescriptorSchema>, revision: string): void {
	if (!descriptor.path.startsWith(`revisions/${revision}/`))
		throw new Error("Registry descriptor path does not match its revision.");
}

function assertManifestBindings(manifest: ModelPresetRegistryManifest): void {
	for (const descriptor of [
		manifest.signed.snapshot,
		manifest.signed.contents.profiles,
		manifest.signed.contents.presets,
	])
		assertDescriptorRevision(descriptor, manifest.signed.revision);
}

function assertSnapshotBindings(manifest: ModelPresetRegistryManifest, snapshot: ModelPresetRegistrySnapshot): void {
	if (
		snapshot.registryRevision !== manifest.signed.registryRevision ||
		snapshot.revision !== manifest.signed.revision ||
		canonicalModelPresetRegistryJson(snapshot.compatibility) !==
			canonicalModelPresetRegistryJson(manifest.signed.compatibility) ||
		canonicalModelPresetRegistryJson(snapshot.provenance) !==
			canonicalModelPresetRegistryJson(manifest.signed.provenance) ||
		canonicalModelPresetRegistryJson(snapshot.contents) !== canonicalModelPresetRegistryJson(manifest.signed.contents)
	)
		throw new Error("Registry snapshot does not match the signed manifest.");
}

function assertContentDescriptor(
	bytes: Uint8Array,
	descriptor: z.infer<typeof DescriptorSchema>,
	description: string,
): void {
	if (bytes.byteLength !== descriptor.bytes) throw new Error(`${description} size mismatch.`);
	if (sha256(bytes) !== descriptor.sha256) throw new Error(`${description} digest mismatch.`);
}

function assertCanonicalJsonDescriptor(
	json: string,
	descriptor: z.infer<typeof DescriptorSchema>,
	description: string,
): void {
	if (Buffer.byteLength(json, "utf8") !== descriptor.bytes) throw new Error(`${description} size mismatch.`);
	if (sha256(json) !== descriptor.sha256) throw new Error(`${description} digest mismatch.`);
}

function selectorIdentityCandidates(selector: string): string[] {
	const suffix = splitSelectorThinkingSuffix(selector);
	return suffix.thinkingLevel === undefined ? [selector] : [selector, suffix.selector];
}

type PresetReferenceIndex = { exact: Set<string>; bare: Set<string>; dynamic: Set<string> };

function presetReferenceIndex(
	presets: readonly { provider: string; id: string }[],
	dynamicProviders: Iterable<string>,
): PresetReferenceIndex {
	return {
		exact: new Set(presets.map(preset => `${preset.provider}/${preset.id}`)),
		bare: new Set(presets.map(preset => preset.id)),
		dynamic: new Set(dynamicProviders),
	};
}

function selectorReferencesPreset(selector: string, index: PresetReferenceIndex): boolean {
	return selectorIdentityCandidates(selector).some(identity => {
		if (index.exact.has(identity) || index.bare.has(identity)) return true;
		const slash = identity.indexOf("/");
		return slash >= 0 && index.dynamic.has(identity.slice(0, slash));
	});
}

function bindingSelectors(binding: string | string[]): string[] {
	return Array.isArray(binding) ? binding : [binding];
}

function assertProfilePresetReferences(
	profiles: ModelPresetRegistryProfiles,
	presets: ModelPresetRegistryPresets,
): void {
	const index = presetReferenceIndex(presets.presets, profiles.dynamicProviders);
	for (const profile of profiles.profiles) {
		for (const binding of Object.values(profile.roleBindings)) {
			for (const selector of bindingSelectors(binding)) {
				if (!selectorReferencesPreset(selector, index))
					throw new Error(`Registry profile ${profile.id} references an unknown model alias.`);
			}
		}
	}
}

function trustedKeysFingerprint(trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>): string {
	if (trustedKeys === MODEL_PRESET_REGISTRY_TRUSTED_KEYS) return "compiled";
	const parts: string[] = [];
	for (const [mapKey, key] of trustedKeys) {
		parts.push(
			`${mapKey}\u0000${key.keyId}\u0000${key.validFrom}\u0000${key.revokedAt ?? ""}\u0000${key.publicKeyPem}`,
		);
	}
	parts.sort();
	return `custom:${sha256(parts.join("\u0001"))}`;
}

function freezeParsedRegistryState(state: RegistryState): RegistryState {
	for (const generation of state.history) {
		Object.freeze(generation.retainedProfiles);
		Object.freeze(generation.retainedPresets);
		Object.freeze(generation.retainedDynamicProviders);
		Object.freeze(generation);
	}
	Object.freeze(state.history);
	return Object.freeze(state);
}

function validateGenerationUncached(
	generation: AcceptedGeneration,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
	allowRevoked: boolean,
): void {
	if (legacyPresetGenerations.has(generation))
		throw new Error("Registry cached preset uses an unsupported thinking Off default.");
	const source = generationSourceBytes.get(generation);
	if (source !== undefined) {
		const cacheKey = source.contentSha256;
		let verifiedState = lruGet(nativeStateVerificationCache, cacheKey);
		if (verifiedState === undefined) {
			verifiedState = verifyRegistryStateBytesNative(source.bytes);
			if (verifiedState.ok && verifiedState.generations.every(gen => gen.ok)) {
				lruSet(nativeStateVerificationCache, cacheKey, verifiedState);
			}
		}
		const verifiedGen = verifiedState.ok ? verifiedState.generations[source.index] : undefined;
		if (verifiedGen?.ok && verifiedGen.manifestSignedCanonicalJson !== undefined) {
			verifyManifest(generation.manifest, trustedKeys, allowRevoked, verifiedGen.manifestSignedCanonicalJson);
			return;
		}
	}
	const { manifest, snapshot, profiles, presets } = generation;
	assertSafeRegistryManifest(manifest);
	verifyManifest(manifest, trustedKeys, allowRevoked);
	assertManifestBindings(manifest);
	assertCanonicalJsonDescriptor(
		canonicalParsedDocumentJson(snapshot),
		manifest.signed.snapshot,
		"Cached registry snapshot",
	);
	assertSafeRegistryDocument(snapshot);
	assertSnapshotBindings(manifest, snapshot);
	assertCanonicalJsonDescriptor(
		canonicalParsedDocumentJson(profiles),
		manifest.signed.contents.profiles,
		"Cached registry profiles",
	);
	assertSafeRegistryDocument(profiles);
	assertRegistryIdentityPolicy(profiles);
	if (
		profiles.revision !== manifest.signed.revision ||
		profiles.profiles.length !== manifest.signed.contents.profiles.count
	)
		throw new Error("Cached registry profile identity is invalid.");
	assertCanonicalJsonDescriptor(
		canonicalParsedDocumentJson(presets),
		manifest.signed.contents.presets,
		"Cached registry presets",
	);
	assertSafeRegistryDocument(presets);
	assertRegistryIdentityPolicy(presets);
	if (
		presets.revision !== manifest.signed.revision ||
		presets.presets.length !== manifest.signed.contents.presets.count
	)
		throw new Error("Cached registry preset identity is invalid.");
	assertProfilePresetReferences(profiles, presets);
	if (sha256(canonicalParsedDocumentJson(manifest)) !== generation.manifestSha256)
		throw new Error("Cached registry manifest digest is invalid.");
	assertSafeRegistryDocument(generation.retainedProfiles);
	assertSafeRegistryDocument(generation.retainedPresets);
	assertSafeRegistryDocument(generation.retainedDynamicProviders);
	const effectiveProfiles: ModelPresetRegistryProfiles = {
		...profiles,
		dynamicProviders: [...generation.retainedDynamicProviders, ...profiles.dynamicProviders],
		profiles: [...generation.retainedProfiles, ...profiles.profiles],
	};
	const effectivePresets: ModelPresetRegistryPresets = {
		...presets,
		presets: [...generation.retainedPresets, ...presets.presets],
	};
	assertRegistryIdentityPolicy(effectiveProfiles);
	assertRegistryIdentityPolicy(effectivePresets);
	assertProfilePresetReferences(effectiveProfiles, effectivePresets);
}

/**
 * Signature and binding verification is a pure function of the generation, the
 * trusted key set, and the revocation allowance, and one accepted-registry read
 * verifies the same generation objects from several recovery angles. The memo
 * records both outcomes per (generation, keysFingerprint, allowance) for the
 * current pass (cleared at the microtask boundary, or held across one
 * background refresh via `holdParsedStates`) so a pass verifies each cached
 * generation's signature once while unchanged bytes still reuse the persistent
 * content-SHA-256 parse and native structural-verification caches across passes.
 */
type GenerationValidationOutcome = { ok: true } | { ok: false; error: unknown };

let generationValidationCache:
	| WeakMap<AcceptedGeneration, Map<string, Map<boolean, GenerationValidationOutcome>>>
	| undefined;
let validationPassHolds = 0;

/** Keeps pass-scoped generation signature results across the tasks of one background refresh. */
function holdParsedStates(): () => void {
	validationPassHolds++;
	return () => {
		validationPassHolds--;
		if (validationPassHolds === 0) generationValidationCache = undefined;
	};
}

function ensureGenerationValidationCache(): WeakMap<
	AcceptedGeneration,
	Map<string, Map<boolean, GenerationValidationOutcome>>
> {
	if (!generationValidationCache) {
		generationValidationCache = new WeakMap();
		queueMicrotask(() => {
			if (validationPassHolds === 0) generationValidationCache = undefined;
		});
	}
	return generationValidationCache;
}

/**
 * Every caller supplies a generation whose documents were already schema-parsed
 * (cache reads through `parseState`, refresh through `parseCanonicalDocument`),
 * so this asserts the cryptographic and structural bindings and returns the
 * input rather than re-deriving an identical parse.
 */
function validateGeneration(
	generation: AcceptedGeneration,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
	allowRevoked = false,
): AcceptedGeneration {
	const cache = ensureGenerationValidationCache();
	let byKeys = cache.get(generation);
	if (!byKeys) {
		byKeys = new Map();
		cache.set(generation, byKeys);
	}
	const keysKey = trustedKeysFingerprint(trustedKeys);
	let byAllowance = byKeys.get(keysKey);
	if (!byAllowance) {
		byAllowance = new Map();
		byKeys.set(keysKey, byAllowance);
	}
	const memoized = byAllowance.get(allowRevoked);
	if (memoized) {
		if (!memoized.ok) throw memoized.error;
		return generation;
	}
	try {
		validateGenerationUncached(generation, trustedKeys, allowRevoked);
	} catch (error) {
		byAllowance.set(allowRevoked, { ok: false, error });
		throw error;
	}
	byAllowance.set(allowRevoked, { ok: true });
	return generation;
}

type RegistryFileStat = {
	dev: number | bigint;
	ino: number | bigint;
	size: number | bigint;
	isFile(): boolean;
	isSymbolicLink(): boolean;
};

function registryFileOpenFlags(): number {
	return (
		fsSync.constants.O_RDONLY |
		(process.platform === "win32" ? 0 : (fsSync.constants.O_NOFOLLOW ?? 0) | (fsSync.constants.O_NONBLOCK ?? 0))
	);
}

function sameRegistryFileIdentity(left: RegistryFileStat, right: RegistryFileStat): boolean {
	return (
		left.isFile() &&
		!left.isSymbolicLink() &&
		right.isFile() &&
		!right.isSymbolicLink() &&
		left.dev === right.dev &&
		left.ino === right.ino
	);
}

function readBoundedRegistryFdSync(fd: number, expectedSize?: number): Buffer {
	const CHUNK_SIZE = 64 * 1024;
	if (expectedSize !== undefined && expectedSize > 0 && expectedSize <= MODEL_PRESET_REGISTRY_MAX_STATE_BYTES) {
		const target = Buffer.allocUnsafe(expectedSize);
		let total = 0;
		while (total < expectedSize) {
			const length = Math.min(CHUNK_SIZE, expectedSize - total);
			const bytesRead = fsSync.readSync(fd, target, total, length, null);
			if (bytesRead === 0) return target.subarray(0, total);
			total += bytesRead;
		}
		// Probe for unexpected trailing growth beyond expectedSize.
		const probe = Buffer.allocUnsafe(1);
		const extra = fsSync.readSync(fd, probe, 0, 1, null);
		if (extra === 0) return target;
		total += extra;
		if (total > MODEL_PRESET_REGISTRY_MAX_STATE_BYTES) throw new Error("Registry cache is oversized.");
		const chunks: Buffer[] = [target, Buffer.from(probe.subarray(0, extra))];
		const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
		for (;;) {
			const length = Math.min(buffer.length, MODEL_PRESET_REGISTRY_MAX_STATE_BYTES + 1 - total);
			const bytesRead = fsSync.readSync(fd, buffer, 0, length, null);
			if (bytesRead === 0) return Buffer.concat(chunks, total);
			total += bytesRead;
			chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
			if (total > MODEL_PRESET_REGISTRY_MAX_STATE_BYTES) throw new Error("Registry cache is oversized.");
		}
	}
	const chunks: Buffer[] = [];
	const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
	let total = 0;
	for (;;) {
		const length = Math.min(buffer.length, MODEL_PRESET_REGISTRY_MAX_STATE_BYTES + 1 - total);
		const bytesRead = fsSync.readSync(fd, buffer, 0, length, null);
		if (bytesRead === 0) return Buffer.concat(chunks, total);
		total += bytesRead;
		chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
		if (total > MODEL_PRESET_REGISTRY_MAX_STATE_BYTES) throw new Error("Registry cache is oversized.");
	}
}

function readRegistryBytesSync(file: string): Buffer | undefined {
	let before: fsSync.Stats;
	try {
		before = fsSync.lstatSync(file);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	if (!before.isFile() || before.isSymbolicLink()) throw new Error("Registry cache path is not a regular file.");
	if (before.size > MODEL_PRESET_REGISTRY_MAX_STATE_BYTES) throw new Error("Registry cache is oversized.");
	let fd: number | undefined;
	try {
		fd = fsSync.openSync(file, registryFileOpenFlags());
		const opened = fsSync.fstatSync(fd);
		if (!sameRegistryFileIdentity(before, opened)) throw new Error("Registry cache path changed while opening.");
		const bytes = readBoundedRegistryFdSync(fd, typeof opened.size === "number" ? opened.size : undefined);
		const finalOpened = fsSync.fstatSync(fd);
		let after: fsSync.Stats;
		try {
			after = fsSync.lstatSync(file);
		} catch (error) {
			throw new Error("Registry cache path changed while reading.", { cause: error });
		}
		if (!sameRegistryFileIdentity(opened, finalOpened) || !sameRegistryFileIdentity(opened, after))
			throw new Error("Registry cache path changed while reading.");
		return bytes;
	} finally {
		if (fd !== undefined) fsSync.closeSync(fd);
	}
}

function readJsonSync(file: string): unknown | undefined {
	const bytes = readRegistryBytesSync(file);
	return bytes === undefined ? undefined : JSON.parse(bytes.toString("utf8"));
}

/**
 * Async cache reads for callers that already have an async lifecycle boundary.
 * Keep the synchronous reader above for legacy startup paths until their
 * constructor-wide migration can be completed without changing public APIs.
 */
async function readRegistryBytesBun(file: string): Promise<Buffer | undefined> {
	let before: fsSync.BigIntStats;
	try {
		before = await fs.lstat(file, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	if (!before.isFile() || before.isSymbolicLink()) throw new Error("Registry cache path is not a regular file.");
	if (before.size > BigInt(MODEL_PRESET_REGISTRY_MAX_STATE_BYTES)) throw new Error("Registry cache is oversized.");
	let handle: FileHandle | undefined;
	try {
		handle = await fs.open(file, registryFileOpenFlags());
		const opened = await handle.stat({ bigint: true });
		if (!sameRegistryFileIdentity(before, opened)) throw new Error("Registry cache path changed while opening.");
		const bunFileFromDescriptor = (Bun.file as unknown as (descriptor: number) => Bun.BunFile)(handle.fd);
		const bytes = Buffer.from(
			await bunFileFromDescriptor.slice(0, MODEL_PRESET_REGISTRY_MAX_STATE_BYTES + 1).arrayBuffer(),
		);
		if (bytes.length > MODEL_PRESET_REGISTRY_MAX_STATE_BYTES) throw new Error("Registry cache is oversized.");
		const finalOpened = await handle.stat({ bigint: true });
		let after: fsSync.BigIntStats;
		try {
			after = await fs.lstat(file, { bigint: true });
		} catch (error) {
			throw new Error("Registry cache path changed while reading.", { cause: error });
		}
		if (!sameRegistryFileIdentity(opened, finalOpened) || !sameRegistryFileIdentity(opened, after))
			throw new Error("Registry cache path changed while reading.");
		return bytes;
	} finally {
		await handle?.close();
	}
}

async function readJsonBun(file: string): Promise<unknown | undefined> {
	const bytes = await readRegistryBytesBun(file);
	return bytes === undefined ? undefined : JSON.parse(bytes.toString("utf8"));
}

function parseState(value: unknown, options: { allowLegacyPresetContent?: boolean } = {}): RegistryState {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Registry cache state is invalid.");
	const state = value as Partial<RegistryState>;
	if (state.version !== 1 || !Array.isArray(state.history))
		throw new Error("Registry cache state version is invalid.");
	for (const field of ["activeRevision", "highestSeenRevision"] as const) {
		const entry = state[field];
		if (entry !== undefined && (!Number.isSafeInteger(entry) || entry <= 0))
			throw new Error(`Registry cache ${field} is invalid.`);
	}
	if (state.highestSeenManifestSha256 !== undefined && !SHA256_PATTERN.test(state.highestSeenManifestSha256))
		throw new Error("Registry cache highest manifest digest is invalid.");
	if (state.lastCheckedAt !== undefined && !Number.isFinite(Date.parse(state.lastCheckedAt)))
		throw new Error("Registry cache check timestamp is invalid.");
	if (state.lastError !== undefined && typeof state.lastError !== "string")
		throw new Error("Registry cache error state is invalid.");
	const lastError = state.lastError === undefined ? undefined : safeError(state.lastError);
	const history = state.history.map((entry, index): AcceptedGeneration => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry))
			throw new Error(`Registry cache generation ${index} is invalid.`);
		const generation = entry as Partial<AcceptedGeneration>;
		const manifest = ModelPresetRegistryManifestSchema.safeParse(generation.manifest);
		const snapshot = ModelPresetRegistrySnapshotSchema.safeParse(generation.snapshot);
		const profiles = ModelPresetRegistryProfilesSchema.safeParse(generation.profiles);
		let legacyPresetContent = false;
		let presets = validateModelPresetRegistryPresets(generation.presets);
		if (presets === undefined && options.allowLegacyPresetContent) {
			presets = validateModelPresetRegistryPresets(generation.presets, true);
			if (presets !== undefined) legacyPresetContent = true;
		}
		const retainedProfiles = z.array(RegistryProfileSchema).max(4096).safeParse(generation.retainedProfiles);
		let retainedPresets = validateRegistryPresetArray(generation.retainedPresets);
		if (retainedPresets === undefined && options.allowLegacyPresetContent) {
			retainedPresets = validateRegistryPresetArray(generation.retainedPresets, true);
			if (retainedPresets !== undefined) legacyPresetContent = true;
		}
		const retainedDynamicProviders = z
			.array(z.string().min(1).max(128).regex(PROFILE_ID_PATTERN))
			.max(128)
			.refine(values => new Set(values).size === values.length)
			.safeParse(generation.retainedDynamicProviders);
		const retainedFromRevision = generation.retainedFromRevision;
		let manifestUrl: string | undefined;
		if (generation.manifestUrl !== undefined) {
			if (typeof generation.manifestUrl !== "string")
				throw new Error(`Registry cache generation ${index} is invalid.`);
			try {
				const parsed = new URL(generation.manifestUrl);
				if (
					parsed.protocol !== "https:" ||
					parsed.username ||
					parsed.password ||
					parsed.search ||
					parsed.hash ||
					parsed.href !== generation.manifestUrl
				)
					throw new Error();
				manifestUrl = parsed.href;
			} catch {
				throw new Error(`Registry cache generation ${index} is invalid.`);
			}
		}
		if (
			!manifest.success ||
			!snapshot.success ||
			!profiles.success ||
			presets === undefined ||
			!retainedProfiles.success ||
			retainedPresets === undefined ||
			!retainedDynamicProviders.success ||
			(retainedFromRevision !== undefined &&
				(!Number.isSafeInteger(retainedFromRevision) || retainedFromRevision <= 0)) ||
			typeof generation.manifestSha256 !== "string" ||
			!SHA256_PATTERN.test(generation.manifestSha256) ||
			typeof generation.acceptedAt !== "string" ||
			!Number.isFinite(Date.parse(generation.acceptedAt)) ||
			(generation.etag !== undefined && typeof generation.etag !== "string") ||
			(generation.manifestOrigin !== undefined &&
				(typeof generation.manifestOrigin !== "string" ||
					!generation.manifestOrigin.startsWith("https://") ||
					new URL(generation.manifestOrigin).origin !== generation.manifestOrigin)) ||
			(generation.revoked !== undefined && typeof generation.revoked !== "boolean")
		)
			throw new Error(`Registry cache generation ${index} is invalid.`);
		const parsedGeneration: AcceptedGeneration = {
			manifest: manifest.data,
			snapshot: snapshot.data,
			profiles: profiles.data,
			presets,
			manifestSha256: generation.manifestSha256,
			acceptedAt: generation.acceptedAt,
			etag: generation.etag,
			manifestUrl,
			manifestOrigin: generation.manifestOrigin,
			retainedProfiles: retainedProfiles.data,
			retainedPresets,
			retainedDynamicProviders: retainedDynamicProviders.data,
			retainedFromRevision,
			revoked: generation.revoked === true,
		};
		if (legacyPresetContent) legacyPresetGenerations.add(parsedGeneration);
		return parsedGeneration;
	});
	return { ...state, version: 1, history, lastError };
}

type ParsedRegistryState = {
	present: boolean;
	state?: RegistryState;
	error?: unknown;
};

type RegistryStateEvidence = {
	state: RegistryState;
	fullyVerified: boolean;
	verifiedGenerations: AcceptedGeneration[];
	legacyCheckpointGenerations: AcceptedGeneration[];
	unverifiedGenerations: AcceptedGeneration[];
	allGenerationsVerified: boolean;
	duplicateRevision: boolean;
	maxUnverifiedRevision?: number;
	activeRevision?: number;
	floor?: { revision: number; manifestSha256: string; legacyManifest?: ModelPresetRegistryManifest };
	unverifiedCheckpointRevision?: number;
	resetShaped: boolean;
};

type RegistryStateRecovery = {
	state: RegistryState;
	stateIsVerified: boolean;
	highestSeenRevision?: number;
	highestSeenManifestSha256?: string;
	legacyCheckpointManifest?: ModelPresetRegistryManifest;
	hadInvalidCopy: boolean;
	firstRun: boolean;
	primaryUnreadable: boolean;
};

type RegistryFileSnapshot =
	| { status: "present"; bytes: Buffer; sha256: string }
	| { status: "absent" }
	| { status: "rejected" }
	| { status: "deferred" };

function parseStateFromBytes(
	bytes: Buffer,
	contentSha256 = sha256(bytes),
	allowLegacyPresetContent = false,
): RegistryState {
	if (allowLegacyPresetContent) {
		const legacyCached = lruGet(parsedStateCache, `${contentSha256}:legacy`);
		if (legacyCached !== undefined) return legacyCached;
	}
	const cached = lruGet(parsedStateCache, contentSha256);
	if (cached !== undefined) return cached;
	const value = JSON.parse(bytes.toString("utf8"));
	let state: RegistryState;
	let cacheKey = contentSha256;
	if (allowLegacyPresetContent) {
		try {
			state = parseState(value);
		} catch (error) {
			try {
				state = parseState(value, { allowLegacyPresetContent: true });
				cacheKey = `${contentSha256}:legacy`;
			} catch {
				throw error;
			}
		}
	} else {
		state = parseState(value);
	}
	state = freezeParsedRegistryState(state);
	for (let index = 0; index < state.history.length; index++) {
		generationSourceBytes.set(state.history[index]!, { bytes, contentSha256, index });
	}
	lruSet(parsedStateCache, cacheKey, state);
	return state;
}

function readParsedStateFromSnapshot(
	snapshot: RegistryFileSnapshot,
	options: { allowLegacyPresetContent?: boolean } = {},
): ParsedRegistryState {
	if (snapshot.status === "absent" || snapshot.status === "deferred") return { present: false };
	if (snapshot.status === "rejected") {
		return { present: true, error: new Error("Registry cache state is unreadable.") };
	}
	try {
		return {
			present: true,
			state: parseStateFromBytes(snapshot.bytes, snapshot.sha256, options.allowLegacyPresetContent === true),
		};
	} catch (error) {
		return { present: true, error };
	}
}

/**
 * Parsed registry states are pure over the raw `state.json` bytes and are cached
 * in the bounded `parsedStateCache` keyed by `sha256(bytes)`. Any 1-bit change
 * on disk produces a different digest and triggers a fresh parse and native
 * verification; unchanged reads (primary + identical backup, status checks,
 * repeated `ModelRegistry` construction) reuse the frozen parsed state without
 * repeating `JSON.parse` or schema validation.
 */
function readParsedStateSync(file: string, options: { allowLegacyPresetContent?: boolean } = {}): ParsedRegistryState {
	try {
		const bytes = readRegistryBytesSync(file);
		if (bytes === undefined) return { present: false };
		return {
			present: true,
			state: parseStateFromBytes(bytes, undefined, options.allowLegacyPresetContent === true),
		};
	} catch (error) {
		return { present: true, error };
	}
}

function isResetShapedState(state: RegistryState): boolean {
	return state.history.length === 0 && state.activeRevision === undefined && state.highestSeenRevision === undefined;
}

function verifyGenerationForRecovery(
	generation: AcceptedGeneration,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
): AcceptedGeneration | undefined {
	try {
		return validateGeneration(generation, trustedKeys);
	} catch {
		try {
			const verified = validateGeneration(generation, trustedKeys, true);
			return { ...verified, revoked: true };
		} catch {
			return undefined;
		}
	}
}

function verifyManifestCheckpointForRecovery(
	generation: Pick<AcceptedGeneration, "manifest" | "manifestSha256">,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
): boolean {
	try {
		const manifest = ModelPresetRegistryManifestSchema.parse(generation.manifest);
		assertSafeRegistryManifest(manifest);
		verifyManifest(manifest, trustedKeys, true);
		assertManifestBindings(manifest);
		return sha256(canonicalModelPresetRegistryJson(manifest)) === generation.manifestSha256;
	} catch {
		return false;
	}
}

function inspectStateEvidence(
	parsed: ParsedRegistryState,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
): RegistryStateEvidence | undefined {
	if (!parsed.state) return undefined;
	const state = parsed.state;
	let fullyVerified = true;
	try {
		validateStateGenerations(state, trustedKeys);
	} catch {
		fullyVerified = false;
	}
	const verifiedGenerations = state.history
		.map(generation => verifyGenerationForRecovery(generation, trustedKeys))
		.filter((generation): generation is AcceptedGeneration => generation !== undefined);
	const legacyCheckpointGenerations = state.history.filter(
		generation =>
			legacyPresetGenerations.has(generation) && verifyManifestCheckpointForRecovery(generation, trustedKeys),
	);
	const verifiedGenerationKeys = new Set(
		verifiedGenerations.map(
			generation => `${generation.manifest.signed.registryRevision}:${generation.manifestSha256}`,
		),
	);
	const legacyCheckpointKeys = new Set(
		legacyCheckpointGenerations.map(
			generation => `${generation.manifest.signed.registryRevision}:${generation.manifestSha256}`,
		),
	);
	const unverifiedGenerations = state.history.filter(generation => {
		const key = `${generation.manifest.signed.registryRevision}:${generation.manifestSha256}`;
		return !verifiedGenerationKeys.has(key) && !legacyCheckpointKeys.has(key);
	});
	const verifiedRevisionSet = new Set<number>();
	let duplicateRevision = false;
	for (const generation of state.history) {
		const revision = generation.manifest.signed.registryRevision;
		if (verifiedRevisionSet.has(revision)) duplicateRevision = true;
		verifiedRevisionSet.add(revision);
	}
	const verifiedGenerationRevisions = new Set(
		verifiedGenerations.map(generation => generation.manifest.signed.registryRevision),
	);
	const maxUnverifiedRevision = state.history
		.map(generation => generation.manifest.signed.registryRevision)
		.filter(revision => !verifiedGenerationRevisions.has(revision))
		.sort((left, right) => right - left)[0];
	const verifiedByRevision = new Map(
		verifiedGenerations.map(generation => [generation.manifest.signed.registryRevision, generation]),
	);
	const activeGeneration =
		state.activeRevision === undefined ? undefined : verifiedByRevision.get(state.activeRevision);
	const activeRevision = activeGeneration && !activeGeneration.revoked ? state.activeRevision : undefined;
	let floor: RegistryStateEvidence["floor"];
	let unverifiedCheckpointRevision: number | undefined;
	if (state.highestSeenRevision !== undefined && state.highestSeenManifestSha256 !== undefined) {
		const checkpoint = verifiedByRevision.get(state.highestSeenRevision);
		if (checkpoint?.manifestSha256 === state.highestSeenManifestSha256)
			floor = { revision: state.highestSeenRevision, manifestSha256: state.highestSeenManifestSha256 };
		else {
			const checkpointCandidate = state.history.find(
				generation => generation.manifest.signed.registryRevision === state.highestSeenRevision,
			);
			if (
				checkpointCandidate?.manifestSha256 === state.highestSeenManifestSha256 &&
				verifyManifestCheckpointForRecovery(checkpointCandidate, trustedKeys)
			)
				floor = { revision: state.highestSeenRevision, manifestSha256: state.highestSeenManifestSha256 };
			else if (checkpointCandidate) unverifiedCheckpointRevision = state.highestSeenRevision;
		}
	}
	for (const generation of verifiedGenerations) {
		const revision = generation.manifest.signed.registryRevision;
		if (!floor || revision > floor.revision) floor = { revision, manifestSha256: generation.manifestSha256 };
	}
	for (const generation of legacyCheckpointGenerations) {
		const revision = generation.manifest.signed.registryRevision;
		if (!floor || revision >= floor.revision)
			floor = { revision, manifestSha256: generation.manifestSha256, legacyManifest: generation.manifest };
	}
	if (state.legacyCheckpointManifest !== undefined) {
		const manifest = ModelPresetRegistryManifestSchema.parse(state.legacyCheckpointManifest);
		const revision = manifest.signed.registryRevision;
		const manifestSha256 = state.highestSeenManifestSha256;
		if (
			revision !== state.highestSeenRevision ||
			!manifestSha256 ||
			!verifyManifestCheckpointForRecovery({ manifest, manifestSha256 }, trustedKeys)
		)
			throw new Error("Registry legacy checkpoint is unverifiable.");
		if (!floor || revision > floor.revision) floor = { revision, manifestSha256, legacyManifest: manifest };
	}
	return {
		state,
		fullyVerified,
		verifiedGenerations,
		legacyCheckpointGenerations,
		unverifiedGenerations,
		allGenerationsVerified: verifiedGenerations.length === state.history.length,
		duplicateRevision,
		maxUnverifiedRevision,
		activeRevision,
		floor,
		unverifiedCheckpointRevision,
		resetShaped: isResetShapedState(state),
	};
}

function recoverStateCopiesSync(
	agentDir: string,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
	options: {
		allowInvalidPrimaryFallback?: boolean;
		allowUnreadablePrimaryFallback?: boolean;
		/** Read-only loads may serve a fully verified backup (and its floor) when the primary cannot be read. */
		allowVerifiedBackupForUnreadablePrimary?: boolean;
		/** Recover signed checkpoints without admitting incompatible legacy presets. */
		allowLegacyCheckpointRecovery?: boolean;
		/** Read-only loads may skip reading state.backup.json when primary is present, non-reset-shaped, and verified. */
		deferBackupIfPrimaryVerified?: boolean;
		pinnedRevision?: number;
		preReadCopies?: { state: RegistryFileSnapshot; backup: RegistryFileSnapshot };
	} = {},
): RegistryStateRecovery {
	const paths = registryPaths(agentDir);
	const allowLegacyPresetContent = options.allowLegacyCheckpointRecovery === true;
	const primary = options.preReadCopies
		? readParsedStateFromSnapshot(options.preReadCopies.state, { allowLegacyPresetContent })
		: readParsedStateSync(paths.state, { allowLegacyPresetContent });
	const primaryUnreadable =
		primary.error !== undefined ||
		(primary.state !== undefined &&
			allowLegacyPresetContent &&
			primary.state.history.some(generation => legacyPresetGenerations.has(generation)));
	const primaryEvidence = inspectStateEvidence(primary, trustedKeys);
	const skipBackupRead =
		options.deferBackupIfPrimaryVerified === true &&
		primary.present &&
		primary.error === undefined &&
		primary.state !== undefined &&
		primaryEvidence?.fullyVerified === true &&
		!primaryEvidence.resetShaped &&
		(options.pinnedRevision === undefined ||
			primary.state.history.some(item => item.manifest.signed.registryRevision === options.pinnedRevision));
	const backup = options.preReadCopies
		? options.preReadCopies.backup.status === "deferred"
			? { present: false }
			: readParsedStateFromSnapshot(options.preReadCopies.backup, { allowLegacyPresetContent })
		: skipBackupRead
			? { present: false }
			: readParsedStateSync(paths.backup, { allowLegacyPresetContent });
	if (!primary.present && !backup.present)
		return {
			state: { version: 1, history: [] },
			stateIsVerified: true,
			hadInvalidCopy: false,
			firstRun: true,
			primaryUnreadable: false,
		};
	const backupEvidence =
		backup.state !== undefined && backup.state === primary.state
			? primaryEvidence
			: inspectStateEvidence(backup, trustedKeys);
	if (
		primary.error !== undefined &&
		!options.allowUnreadablePrimaryFallback &&
		!(options.allowVerifiedBackupForUnreadablePrimary && backupEvidence?.fullyVerified)
	)
		throw new Error("Registry primary cache state is unreadable.");
	if (allowLegacyPresetContent) {
		const evidenceCopies = [primaryEvidence, backupEvidence];
		if (
			evidenceCopies.some(
				evidence => evidence?.floor?.legacyManifest || (evidence?.legacyCheckpointGenerations.length ?? 0) > 0,
			)
		) {
			const hasUnverified = evidenceCopies.some(evidence => (evidence?.unverifiedGenerations.length ?? 0) > 0);
			const hasDuplicate = evidenceCopies.some(evidence => evidence?.duplicateRevision === true);
			const legacyFloors = evidenceCopies
				.flatMap(evidence => (evidence?.floor ? [evidence.floor] : []))
				.sort((left, right) => right.revision - left.revision);
			const legacyFloor = legacyFloors[0];
			if (
				legacyFloor &&
				legacyFloors.some(
					item => item.revision === legacyFloor.revision && item.manifestSha256 !== legacyFloor.manifestSha256,
				)
			)
				throw new Error(`Registry cache contains conflicting verified revision ${legacyFloor.revision}.`);
			if (!hasUnverified && !hasDuplicate && legacyFloor) {
				const byRevision = new Map<number, AcceptedGeneration>();
				for (const evidence of evidenceCopies) {
					if (!evidence) continue;
					for (const generation of evidence.verifiedGenerations) {
						const revision = generation.manifest.signed.registryRevision;
						const existing = byRevision.get(revision);
						if (existing && existing.manifestSha256 !== generation.manifestSha256)
							throw new Error(`Registry cache contains conflicting verified revision ${revision}.`);
						if (!existing || (generation.revoked && !existing.revoked)) byRevision.set(revision, generation);
					}
				}
				// Recognized legacy checkpoint generations are expected during upgrade recovery;
				// only an unreadable copy invalidates independently verified state.
				const hadInvalidCopy =
					(primary.present && (primary.error !== undefined || primaryEvidence === undefined)) ||
					(backup.present && (backup.error !== undefined || backupEvidence === undefined));
				const history = [...byRevision.values()].sort(
					(left, right) => right.manifest.signed.registryRevision - left.manifest.signed.registryRevision,
				);
				const preferredEvidence =
					primaryEvidence?.activeRevision !== undefined
						? primaryEvidence
						: backupEvidence?.activeRevision !== undefined
							? backupEvidence
							: (primaryEvidence ?? backupEvidence);
				const activeRevision =
					preferredEvidence?.activeRevision !== undefined && byRevision.has(preferredEvidence.activeRevision)
						? preferredEvidence.activeRevision
						: undefined;
				const boundGeneration = byRevision.get(legacyFloor.revision);
				if (boundGeneration && boundGeneration.manifestSha256 !== legacyFloor.manifestSha256)
					throw new Error(`Registry cache contains conflicting verified revision ${legacyFloor.revision}.`);
				if (boundGeneration?.manifestSha256 === legacyFloor.manifestSha256) {
					const recovered: RegistryState = {
						...(preferredEvidence?.state ?? {}),
						legacyCheckpointManifest: undefined,
						version: 1,
						activeRevision,
						highestSeenRevision: legacyFloor.revision,
						highestSeenManifestSha256: legacyFloor.manifestSha256,
						history,
						lastCheckedAt: preferredEvidence?.state.lastCheckedAt,
						lastError: preferredEvidence?.state.lastError,
					};
					validateStateGenerations(recovered, trustedKeys);
					return {
						state: recovered,
						stateIsVerified: true,
						highestSeenRevision: legacyFloor.revision,
						highestSeenManifestSha256: legacyFloor.manifestSha256,
						hadInvalidCopy,
						firstRun: false,
						primaryUnreadable,
					};
				}
				if (history.length > 0) {
					// Keep independently verified older generations and their pins usable,
					// while retaining the unbound legacy revision as a separate floor.
					const highestVerified = history[0]!;
					const recovered: RegistryState = {
						...(preferredEvidence?.state ?? {}),
						legacyCheckpointManifest: undefined,
						version: 1,
						activeRevision,
						highestSeenRevision: highestVerified.manifest.signed.registryRevision,
						highestSeenManifestSha256: highestVerified.manifestSha256,
						history,
						lastCheckedAt: preferredEvidence?.state.lastCheckedAt,
						lastError: preferredEvidence?.state.lastError,
					};
					try {
						validateStateGenerations(recovered, trustedKeys);
						return {
							state: recovered,
							stateIsVerified: true,
							highestSeenRevision: legacyFloor.revision,
							highestSeenManifestSha256: legacyFloor.manifestSha256,
							legacyCheckpointManifest: legacyFloor.legacyManifest,
							hadInvalidCopy,
							firstRun: false,
							primaryUnreadable,
						};
					} catch {
						// Fall through to the unbound-floor recovery when the verified history
						// cannot form a valid state.
					}
				}
				return {
					state: { version: 1, history: [] },
					stateIsVerified: false,
					highestSeenRevision: legacyFloor.revision,
					highestSeenManifestSha256: legacyFloor.manifestSha256,
					hadInvalidCopy,
					firstRun: false,
					primaryUnreadable,
				};
			}
		}
	}
	if (
		primaryEvidence &&
		!primaryEvidence.resetShaped &&
		(!primaryEvidence.allGenerationsVerified || primaryEvidence.duplicateRevision)
	)
		if (!options.allowInvalidPrimaryFallback || !backupEvidence?.fullyVerified) {
			validateStateGenerations(primaryEvidence.state, trustedKeys);
		}
	if (
		backupEvidence &&
		(!backupEvidence.allGenerationsVerified || backupEvidence.duplicateRevision) &&
		(!primaryEvidence?.fullyVerified || primaryEvidence.resetShaped)
	)
		throw new Error("Registry backup cache contains an unverifiable accepted generation.");
	const evidences = [primaryEvidence, backupEvidence].filter(
		(evidence): evidence is RegistryStateEvidence => evidence !== undefined,
	);
	const byRevision = new Map<number, AcceptedGeneration>();
	for (const evidence of evidences) {
		for (const generation of evidence.verifiedGenerations) {
			const revision = generation.manifest.signed.registryRevision;
			const existing = byRevision.get(revision);
			if (existing && existing.manifestSha256 !== generation.manifestSha256)
				throw new Error(`Registry cache contains conflicting verified revision ${revision}.`);
			if (!existing || (generation.revoked && !existing.revoked)) byRevision.set(revision, generation);
		}
	}
	const floors = evidences.flatMap(evidence => (evidence.floor ? [evidence.floor] : []));
	const floor = floors.sort((left, right) => right.revision - left.revision)[0];
	if (
		primaryEvidence?.unverifiedCheckpointRevision !== undefined &&
		(primaryEvidence.unverifiedCheckpointRevision > (floor?.revision ?? 0) || floor === undefined)
	)
		throw new Error("Registry primary cache anti-rollback checkpoint is unverifiable.");
	if (
		primaryEvidence?.maxUnverifiedRevision !== undefined &&
		(primaryEvidence.maxUnverifiedRevision > (floor?.revision ?? 0) || floor === undefined)
	)
		throw new Error("Registry primary cache contains a revision without a verified checkpoint.");
	const primaryUsable =
		primaryEvidence !== undefined &&
		(!primaryEvidence.resetShaped
			? backupEvidence === undefined || primaryEvidence.fullyVerified
			: backupEvidence === undefined);
	const preferred = primaryUsable
		? primaryEvidence
		: options.allowInvalidPrimaryFallback && backupEvidence?.fullyVerified
			? backupEvidence
			: primaryEvidence && primary.error === undefined
				? primaryEvidence
				: (backupEvidence ?? primaryEvidence);
	const activeRevision =
		preferred?.activeRevision !== undefined && byRevision.has(preferred.activeRevision)
			? preferred.activeRevision
			: undefined;
	const history = [...byRevision.values()].sort(
		(left, right) => right.manifest.signed.registryRevision - left.manifest.signed.registryRevision,
	);
	const hadInvalidCopy =
		(primary.present && (primary.error !== undefined || primaryEvidence?.fullyVerified !== true)) ||
		(backup.present && (backup.error !== undefined || backupEvidence?.fullyVerified !== true));
	const firstRun =
		!hadInvalidCopy &&
		evidences.length > 0 &&
		evidences.every(evidence => evidence.resetShaped) &&
		floor === undefined;
	if (floor === undefined && !firstRun)
		throw new Error("Registry cache anti-rollback checkpoint cannot be reconstructed.");
	const recovered: RegistryState = {
		...(preferred?.state ?? {}),
		version: 1,
		activeRevision,
		highestSeenRevision: floor?.revision,
		highestSeenManifestSha256: floor?.manifestSha256,
		history,
		lastCheckedAt: preferred?.state.lastCheckedAt,
		lastError: preferred?.state.lastError,
	};
	try {
		validateStateGenerations(recovered, trustedKeys);
	} catch (error) {
		if (!preferred?.fullyVerified) throw error;
		if (
			preferred.state.highestSeenRevision !== undefined &&
			floor !== undefined &&
			preferred.state.highestSeenRevision >= floor.revision
		)
			return {
				state: preferred.state,
				stateIsVerified: true,
				highestSeenRevision: preferred.state.highestSeenRevision,
				highestSeenManifestSha256: preferred.state.highestSeenManifestSha256,
				hadInvalidCopy,
				firstRun: false,
				primaryUnreadable,
			};
		throw error;
	}
	return {
		state: recovered,
		stateIsVerified: true,
		highestSeenRevision: floor?.revision,
		highestSeenManifestSha256: floor?.manifestSha256,
		hadInvalidCopy,
		firstRun,
		primaryUnreadable,
	};
}

function parseControlValue(value: unknown): RegistryControl {
	if (value === undefined) return { version: 1, disabled: false };
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Registry control state is invalid.");
	const control = value as Partial<RegistryControl>;
	if (control.version !== 1 || typeof control.disabled !== "boolean")
		throw new Error("Registry control version is invalid.");
	if (
		control.pinnedRevision !== undefined &&
		(!Number.isSafeInteger(control.pinnedRevision) || control.pinnedRevision <= 0)
	)
		throw new Error("Registry pin is invalid.");
	return { version: 1, disabled: control.disabled, pinnedRevision: control.pinnedRevision };
}

function loadControlFromSnapshot(snapshot: RegistryFileSnapshot): RegistryControl {
	if (snapshot.status === "absent" || snapshot.status === "deferred") return { version: 1, disabled: false };
	if (snapshot.status === "rejected") throw new Error("Registry control state is unreadable.");
	return parseControlValue(JSON.parse(snapshot.bytes.toString("utf8")));
}

function loadControlSync(agentDir: string): RegistryControl {
	return parseControlValue(readJsonSync(registryPaths(agentDir).control));
}

async function loadControlBun(agentDir: string): Promise<RegistryControl> {
	return parseControlValue(await readJsonBun(registryPaths(agentDir).control));
}

async function syncDirectory(directory: string): Promise<void> {
	// Windows does not expose a directory fsync barrier through Bun/Node. The
	// temporary file is still synced before atomic rename; only persistence of
	// the renamed directory entry across sudden power loss is weaker there.
	if (process.platform === "win32") return;
	const handle = await fs.open(directory, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function exactFileIdentity(file: string): Promise<NativeExactFileIdentity> {
	const [bytes, stat, parent] = await Promise.all([
		fs.readFile(file),
		fs.lstat(file, { bigint: true }),
		fs.lstat(path.dirname(file), { bigint: true }),
	]);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n)
		throw new Error("Registry cache replacement requires a stable single-link regular file.");
	return {
		dev: stat.dev,
		ino: stat.ino,
		nlink: stat.nlink,
		parentDev: parent.dev,
		parentIno: parent.ino,
		size: stat.size,
		mtimeNs: stat.mtimeNs,
		sha256: sha256(bytes),
	};
}

async function writeAtomicJson(file: string, value: unknown): Promise<void> {
	await writeAtomicBytes(file, Buffer.from(`${JSON.stringify(value)}\n`, "utf8"));
}

async function writeAtomicBytes(file: string, bytes: Buffer): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
	const handle = await fs.open(temporary, "wx", 0o600);
	try {
		await handle.writeFile(bytes);
		await handle.sync();
	} finally {
		await handle.close();
	}
	try {
		if (process.platform === "win32") {
			let destinationExists = true;
			try {
				await fs.lstat(file);
			} catch (error) {
				if (!isEnoent(error)) throw error;
				destinationExists = false;
			}
			if (destinationExists) {
				const [sourceIdentity, destinationIdentity] = await Promise.all([
					exactFileIdentity(temporary),
					exactFileIdentity(file),
				]);
				const replaced = exactReplacePathNative(temporary, file, sourceIdentity, destinationIdentity);
				if (!replaced.ok)
					throw new Error(`Native Windows registry cache replacement failed: ${replaced.code ?? "unknown"}.`);
			} else {
				await fs.rename(temporary, file);
			}
		} else await fs.rename(temporary, file);
		await syncDirectory(path.dirname(file));
	} catch (error) {
		await fs.rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

function effectiveAgentDir(dependencies: ModelPresetRegistryDependencies): string {
	return dependencies.agentDir ?? getAgentDir();
}
function effectiveTrustedKeys(
	dependencies: ModelPresetRegistryDependencies,
	agentDir = effectiveAgentDir(dependencies),
) {
	return getModelPresetRegistryTestTrustedKeys(agentDir) ?? MODEL_PRESET_REGISTRY_TRUSTED_KEYS;
}
function effectiveManifestUrl(dependencies: ModelPresetRegistryDependencies): string {
	return (
		dependencies.manifestUrl ?? $credentialEnv("GJC_MODEL_PRESET_REGISTRY_URL") ?? DEFAULT_MODEL_PRESET_REGISTRY_URL
	);
}
function environmentDisabled(): boolean {
	return /^(?:1|true|yes|on)$/i.test($credentialEnv("GJC_MODEL_PRESET_REGISTRY_DISABLED") ?? "");
}
function assertHttpsUrl(raw: string, description: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`${description} is invalid.`);
	}
	if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
		throw new Error(`${description} must use credential-free HTTPS.`);
	return url;
}
function assertRegistryUrl(url: URL, manifestUrl: URL, allowTestUrls: boolean): void {
	if (allowTestUrls || manifestUrl.href !== DEFAULT_MODEL_PRESET_REGISTRY_URL) {
		if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
			throw new Error("Registry content URL must use credential-free HTTPS.");
		if (url.origin !== manifestUrl.origin) throw new Error("Registry content URL changed origin.");
		return;
	}
	if (
		url.hostname !== "raw.githubusercontent.com" ||
		url.port ||
		url.search ||
		url.hash ||
		!url.pathname.startsWith(REGISTRY_RAW_PATH_PREFIX) ||
		url.origin !== manifestUrl.origin
	)
		throw new Error("Registry content URL is outside the approved immutable registry namespace.");
}
function descriptorUrl(descriptor: z.infer<typeof DescriptorSchema>, manifestUrl: URL, allowTestUrls: boolean): URL {
	const url = new URL(descriptor.path, manifestUrl);
	assertRegistryUrl(url, manifestUrl, allowTestUrls);
	return url;
}

/**
 * Projects registry profiles against the presets this build loads. A profile with a
 * role whose every selector targets a dropped preset (unsupported API) is omitted,
 * matching the runtime registry, so profile preflight never admits a profile that
 * activation would reject.
 */
function generationProfiles(
	generation: AcceptedGeneration,
	presets: readonly Model<Api>[],
): Map<string, ModelProfileDefinition> {
	const index = presetReferenceIndex(presets, [
		...generation.retainedDynamicProviders,
		...generation.profiles.dynamicProviders,
	]);
	const definitions = [...generation.retainedProfiles, ...generation.profiles.profiles].filter(profile =>
		Object.values(profile.roleBindings).every(binding =>
			bindingSelectors(binding).some(selector => selectorReferencesPreset(selector, index)),
		),
	);
	return new Map(
		definitions.map(profile => [
			profile.id,
			{
				name: profile.id,
				displayName: profile.displayName,
				providerGroup: profile.providerGroup,
				requiredProviders: [...profile.requiredProviders],
				alternativeProviderGroups: profile.alternativeProviderGroups?.map(group => [...group]),
				modelMapping: { ...profile.roleBindings } as Partial<Record<ModelProfileRole, string | string[]>>,
				source: "registry" as const,
			},
		]),
	);
}
function generationPresets(generation: AcceptedGeneration): Model<Api>[] {
	return [...generation.retainedPresets, ...generation.presets.presets]
		.filter(preset => SUPPORTED_PRESET_APIS.has(preset.api))
		.map(preset => ({ ...preset }) as Model<Api>);
}

type BackgroundRefreshStatusSnapshot = Pick<
	ModelPresetRegistryStatus,
	"disabled" | "pinnedRevision" | "activeRevision" | "manifestSha256" | "cacheHealth" | "lastCheckedAt"
>;

const acceptedRegistryStatusSnapshot = new WeakMap<AcceptedModelPresetRegistry, BackgroundRefreshStatusSnapshot>();

function acceptedRegistryFromState(
	agentDir: string,
	dependencies: Omit<ModelPresetRegistryDependencies, "agentDir">,
	control: RegistryControl,
	state: RegistryState,
	primaryUnreadable = false,
	trustedKeysOverride?: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
): AcceptedModelPresetRegistry {
	const trustedKeys = trustedKeysOverride ?? effectiveTrustedKeys(dependencies, agentDir);
	state = recoverStateForRead(state, trustedKeys);
	const cacheHealth: ModelPresetRegistryStatus["cacheHealth"] = primaryUnreadable
		? "corrupt"
		: state.history.length > 0
			? "valid"
			: "empty";
	const pinnedGeneration =
		control.pinnedRevision === undefined
			? undefined
			: state.history.find(item => item.manifest.signed.registryRevision === control.pinnedRevision);
	const staleControlPin =
		control.pinnedRevision !== undefined && (pinnedGeneration === undefined || pinnedGeneration.revoked === true);
	const revision = staleControlPin ? state.activeRevision : (control.pinnedRevision ?? state.activeRevision);
	const generation = state.history.find(item => item.manifest.signed.registryRevision === revision);
	if (revision !== undefined && !generation)
		throw new Error(`Registry selected revision ${revision} is missing from accepted history.`);
	const effectivePinnedRevision = staleControlPin ? undefined : control.pinnedRevision;
	if (!generation) {
		const result: AcceptedModelPresetRegistry = {
			profiles: new Map(),
			presets: [],
			dynamicProviders: [],
			retainedProfiles: [],
			retainedPresets: [],
			disabled: false,
			pinnedRevision: effectivePinnedRevision,
		};
		acceptedRegistryStatusSnapshot.set(result, {
			disabled: false,
			pinnedRevision: effectivePinnedRevision,
			activeRevision: undefined,
			manifestSha256: undefined,
			cacheHealth,
			lastCheckedAt: state.lastCheckedAt,
		});
		return result;
	}
	const valid = validateGeneration(generation, trustedKeys);
	const presets = generationPresets(valid);
	const result: AcceptedModelPresetRegistry = {
		profiles: generationProfiles(valid, presets),
		presets,
		dynamicProviders: [...new Set([...valid.retainedDynamicProviders, ...valid.profiles.dynamicProviders])],
		revision: valid.manifest.signed.registryRevision,
		revisionId: valid.manifest.signed.revision,
		manifestSha256: valid.manifestSha256,
		keyId: valid.manifest.signature.keyId,
		sourceRevision: valid.manifest.signed.provenance.sourceRevision,
		retainedProfiles: valid.retainedProfiles.map(profile => profile.id),
		retainedPresets: valid.retainedPresets.map(preset => `${preset.provider}/${preset.id}`),
		disabled: false,
		pinnedRevision: effectivePinnedRevision,
	};
	acceptedRegistryStatusSnapshot.set(result, {
		disabled: false,
		pinnedRevision: effectivePinnedRevision,
		activeRevision: valid.manifest.signed.registryRevision,
		manifestSha256: valid.manifestSha256,
		cacheHealth,
		lastCheckedAt: state.lastCheckedAt,
	});
	return result;
}

/**
 * Accepted-registry reads are pure over the on-disk state, backup, and control
 * files, and a single launch resolves the registry from several subsystems.
 * The memo keys on the content digest of those inputs, so any byte change from
 * any writer (refresh, rollback, pin, tampering) is re-verified from scratch
 * while an unchanged launch pays the verification cost once. Digesting the
 * inputs is bounded by their size cap and stays far below the signature,
 * schema, and canonical-form work it replaces.
 */
const acceptedRegistryReadCache = new Map<string, { fingerprint: string; value: AcceptedModelPresetRegistry }>();

function cloneAcceptedModelPresetRegistry(value: AcceptedModelPresetRegistry): AcceptedModelPresetRegistry {
	const cloned: AcceptedModelPresetRegistry = {
		...value,
		profiles: new Map(
			[...value.profiles].map(([id, profile]) => [id, structuredClone(profile)] as [string, ModelProfileDefinition]),
		),
		presets: structuredClone(value.presets),
		dynamicProviders: [...value.dynamicProviders],
		retainedProfiles: [...value.retainedProfiles],
		retainedPresets: [...value.retainedPresets],
	};
	const statusSnapshot = acceptedRegistryStatusSnapshot.get(value);
	if (statusSnapshot !== undefined) acceptedRegistryStatusSnapshot.set(cloned, statusSnapshot);
	return cloned;
}

type AcceptedRegistrySnapshots = {
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>;
	state: RegistryFileSnapshot;
	backup: RegistryFileSnapshot;
	control: RegistryFileSnapshot;
	fingerprint: string;
	hasRejected: boolean;
};

function readRegistryFileSnapshotSync(file: string): RegistryFileSnapshot {
	try {
		const bytes = readRegistryBytesSync(file);
		return bytes === undefined ? { status: "absent" } : { status: "present", bytes, sha256: sha256(bytes) };
	} catch (error) {
		return isEnoent(error) ? { status: "absent" } : { status: "rejected" };
	}
}

async function readRegistryFileSnapshotAsync(file: string): Promise<RegistryFileSnapshot> {
	try {
		const bytes = await readRegistryBytesBun(file);
		return bytes === undefined ? { status: "absent" } : { status: "present", bytes, sha256: sha256(bytes) };
	} catch (error) {
		return isEnoent(error) ? { status: "absent" } : { status: "rejected" };
	}
}

function registrySnapshotFingerprint(snapshot: RegistryFileSnapshot): string {
	return snapshot.status === "present" ? snapshot.sha256 : snapshot.status;
}

function buildAcceptedRegistrySnapshots(
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
	state: RegistryFileSnapshot,
	backup: RegistryFileSnapshot,
	control: RegistryFileSnapshot,
): AcceptedRegistrySnapshots {
	const fingerprint = [
		trustedKeysFingerprint(trustedKeys),
		registrySnapshotFingerprint(state),
		registrySnapshotFingerprint(backup),
		registrySnapshotFingerprint(control),
	].join("|");
	return {
		trustedKeys,
		state,
		backup,
		control,
		fingerprint,
		hasRejected: state.status === "rejected" || backup.status === "rejected" || control.status === "rejected",
	};
}

async function listRegistryDirEntriesAsync(dir: string): Promise<Set<string> | "absent" | undefined> {
	try {
		return new Set(await fs.readdir(dir));
	} catch (error) {
		return isEnoent(error) ? "absent" : undefined;
	}
}

function canDeferBackupForPrimary(
	stateSnapshot: RegistryFileSnapshot,
	control: RegistryControl,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
): boolean {
	if (stateSnapshot.status !== "present") return false;
	const parsed = readParsedStateFromSnapshot(stateSnapshot);
	if (!parsed.present || parsed.error !== undefined || !parsed.state) return false;
	if (isResetShapedState(parsed.state)) return false;
	const evidence = inspectStateEvidence(parsed, trustedKeys);
	if (!evidence?.fullyVerified) return false;
	if (
		control.pinnedRevision !== undefined &&
		!parsed.state.history.some(item => item.manifest.signed.registryRevision === control.pinnedRevision)
	) {
		return false;
	}
	return true;
}
function readAcceptedRegistrySnapshotsSync(
	agentDir: string,
	dependencies: Omit<ModelPresetRegistryDependencies, "agentDir">,
): AcceptedRegistrySnapshots {
	const paths = registryPaths(agentDir);
	const trustedKeys = effectiveTrustedKeys(dependencies, agentDir);
	const control = readRegistryFileSnapshotSync(paths.control);
	if (control.status === "rejected") {
		return buildAcceptedRegistrySnapshots(trustedKeys, { status: "deferred" }, { status: "deferred" }, control);
	}
	let parsedControl: RegistryControl;
	try {
		parsedControl = loadControlFromSnapshot(control);
	} catch {
		return buildAcceptedRegistrySnapshots(trustedKeys, { status: "deferred" }, { status: "deferred" }, control);
	}
	if (parsedControl.disabled) {
		return buildAcceptedRegistrySnapshots(trustedKeys, { status: "deferred" }, { status: "deferred" }, control);
	}
	const state = readRegistryFileSnapshotSync(paths.state);
	if (state.status === "present") {
		const deferredSnapshots = buildAcceptedRegistrySnapshots(trustedKeys, state, { status: "deferred" }, control);
		const cached = acceptedRegistryReadCache.get(agentDir);
		if (cached && cached.fingerprint === deferredSnapshots.fingerprint) {
			return deferredSnapshots;
		}
		if (canDeferBackupForPrimary(state, parsedControl, trustedKeys)) {
			return deferredSnapshots;
		}
	}
	const backup = readRegistryFileSnapshotSync(paths.backup);
	return buildAcceptedRegistrySnapshots(trustedKeys, state, backup, control);
}

async function readAcceptedRegistrySnapshotsAsync(
	agentDir: string,
	dependencies: Omit<ModelPresetRegistryDependencies, "agentDir">,
): Promise<AcceptedRegistrySnapshots> {
	const paths = registryPaths(agentDir);
	const trustedKeys = effectiveTrustedKeys(dependencies, agentDir);
	const entries = await listRegistryDirEntriesAsync(paths.root);
	if (entries === "absent") {
		return buildAcceptedRegistrySnapshots(
			trustedKeys,
			{ status: "absent" },
			{ status: "absent" },
			{ status: "absent" },
		);
	}
	const control: RegistryFileSnapshot =
		entries !== undefined && !entries.has("control.json")
			? { status: "absent" }
			: await readRegistryFileSnapshotAsync(paths.control);
	if (control.status === "rejected") {
		return buildAcceptedRegistrySnapshots(trustedKeys, { status: "deferred" }, { status: "deferred" }, control);
	}
	let parsedControl: RegistryControl;
	try {
		parsedControl = loadControlFromSnapshot(control);
	} catch {
		return buildAcceptedRegistrySnapshots(trustedKeys, { status: "deferred" }, { status: "deferred" }, control);
	}
	if (parsedControl.disabled) {
		return buildAcceptedRegistrySnapshots(trustedKeys, { status: "deferred" }, { status: "deferred" }, control);
	}
	const state: RegistryFileSnapshot =
		entries !== undefined && !entries.has("state.json")
			? { status: "absent" }
			: await readRegistryFileSnapshotAsync(paths.state);
	if (state.status === "present") {
		const deferredSnapshots = buildAcceptedRegistrySnapshots(trustedKeys, state, { status: "deferred" }, control);
		const cached = acceptedRegistryReadCache.get(agentDir);
		if (cached && cached.fingerprint === deferredSnapshots.fingerprint) {
			return deferredSnapshots;
		}
		if (canDeferBackupForPrimary(state, parsedControl, trustedKeys)) {
			return deferredSnapshots;
		}
	}
	const backup: RegistryFileSnapshot =
		entries !== undefined && !entries.has("state.backup.json")
			? { status: "absent" }
			: await readRegistryFileSnapshotAsync(paths.backup);
	return buildAcceptedRegistrySnapshots(trustedKeys, state, backup, control);
}

/** Only the dependency-free startup read is memoized; injected dependencies always recompute. */
function acceptedRegistryReadIsCacheable(dependencies: Omit<ModelPresetRegistryDependencies, "agentDir">): boolean {
	return Object.keys(dependencies).length === 0;
}

export function loadAcceptedModelPresetRegistry(
	agentDir = getAgentDir(),
	dependencies: Omit<ModelPresetRegistryDependencies, "agentDir"> = {},
): AcceptedModelPresetRegistry {
	if (!acceptedRegistryReadIsCacheable(dependencies) || environmentDisabled())
		return loadAcceptedModelPresetRegistryUncached(agentDir, dependencies);
	const snapshots = readAcceptedRegistrySnapshotsSync(agentDir, dependencies);
	if (snapshots.hasRejected) return loadAcceptedModelPresetRegistryUncached(agentDir, dependencies);
	const cached = acceptedRegistryReadCache.get(agentDir);
	if (cached && cached.fingerprint === snapshots.fingerprint) return cloneAcceptedModelPresetRegistry(cached.value);
	const value = loadAcceptedModelPresetRegistryUncached(agentDir, dependencies, snapshots);
	acceptedRegistryReadCache.set(agentDir, { fingerprint: snapshots.fingerprint, value });
	return cloneAcceptedModelPresetRegistry(value);
}

function loadAcceptedModelPresetRegistryUncached(
	agentDir: string,
	dependencies: Omit<ModelPresetRegistryDependencies, "agentDir">,
	preReadSnapshots?: AcceptedRegistrySnapshots,
): AcceptedModelPresetRegistry {
	if (environmentDisabled()) {
		const result: AcceptedModelPresetRegistry = {
			profiles: new Map(),
			presets: [],
			dynamicProviders: [],
			retainedProfiles: [],
			retainedPresets: [],
			disabled: true,
		};
		acceptedRegistryStatusSnapshot.set(result, {
			disabled: true,
			cacheHealth: "empty",
		});
		return result;
	}
	let control: RegistryControl;
	try {
		control = preReadSnapshots ? loadControlFromSnapshot(preReadSnapshots.control) : loadControlSync(agentDir);
	} catch (error) {
		return {
			profiles: new Map(),
			presets: [],
			dynamicProviders: [],
			retainedProfiles: [],
			retainedPresets: [],
			error: safeError(error),
			disabled: environmentDisabled(),
		};
	}
	const disabled = control.disabled || environmentDisabled();
	if (disabled) {
		const result: AcceptedModelPresetRegistry = {
			profiles: new Map(),
			presets: [],
			dynamicProviders: [],
			retainedProfiles: [],
			retainedPresets: [],
			disabled: true,
			pinnedRevision: control.pinnedRevision,
		};
		acceptedRegistryStatusSnapshot.set(result, {
			disabled: true,
			pinnedRevision: control.pinnedRevision,
			cacheHealth: "empty",
		});
		return result;
	}
	try {
		const trustedKeys = preReadSnapshots?.trustedKeys ?? effectiveTrustedKeys(dependencies, agentDir);
		const recovery = recoverStateCopiesSync(agentDir, trustedKeys, {
			allowVerifiedBackupForUnreadablePrimary: true,
			allowLegacyCheckpointRecovery: true,
			deferBackupIfPrimaryVerified: true,
			pinnedRevision: control.pinnedRevision,
			...(preReadSnapshots
				? { preReadCopies: { state: preReadSnapshots.state, backup: preReadSnapshots.backup } }
				: {}),
		});
		return acceptedRegistryFromState(
			agentDir,
			dependencies,
			control,
			recovery.state,
			recovery.primaryUnreadable,
			trustedKeys,
		);
	} catch (error) {
		return {
			profiles: new Map(),
			presets: [],
			dynamicProviders: [],
			retainedProfiles: [],
			retainedPresets: [],
			error: safeError(error),
			disabled: false,
			pinnedRevision: control.pinnedRevision,
		};
	}
}

/**
 * Async accepted-registry loader for validation paths that can await disk I/O.
 * It mirrors the synchronous loader's fail-closed result contract while using
 * Bun file reads for state/control payloads.
 */
export async function loadAcceptedModelPresetRegistryAsync(
	agentDir = getAgentDir(),
	dependencies: Omit<ModelPresetRegistryDependencies, "agentDir"> = {},
): Promise<AcceptedModelPresetRegistry> {
	if (!acceptedRegistryReadIsCacheable(dependencies) || environmentDisabled())
		return loadAcceptedModelPresetRegistryAsyncUncached(agentDir, dependencies);
	const snapshots = await readAcceptedRegistrySnapshotsAsync(agentDir, dependencies);
	if (snapshots.hasRejected) return loadAcceptedModelPresetRegistryAsyncUncached(agentDir, dependencies);
	const cached = acceptedRegistryReadCache.get(agentDir);
	if (cached && cached.fingerprint === snapshots.fingerprint) return cloneAcceptedModelPresetRegistry(cached.value);
	const value = loadAcceptedModelPresetRegistryUncached(agentDir, dependencies, snapshots);
	acceptedRegistryReadCache.set(agentDir, { fingerprint: snapshots.fingerprint, value });
	return cloneAcceptedModelPresetRegistry(value);
}

async function loadAcceptedModelPresetRegistryAsyncUncached(
	agentDir: string,
	dependencies: Omit<ModelPresetRegistryDependencies, "agentDir">,
): Promise<AcceptedModelPresetRegistry> {
	if (environmentDisabled()) {
		const result: AcceptedModelPresetRegistry = {
			profiles: new Map(),
			presets: [],
			dynamicProviders: [],
			retainedProfiles: [],
			retainedPresets: [],
			disabled: true,
		};
		acceptedRegistryStatusSnapshot.set(result, {
			disabled: true,
			cacheHealth: "empty",
		});
		return result;
	}
	let control: RegistryControl;
	try {
		control = await loadControlBun(agentDir);
	} catch (error) {
		return {
			profiles: new Map(),
			presets: [],
			dynamicProviders: [],
			retainedProfiles: [],
			retainedPresets: [],
			error: safeError(error),
			disabled: environmentDisabled(),
		};
	}
	const disabled = control.disabled || environmentDisabled();
	if (disabled) {
		const result: AcceptedModelPresetRegistry = {
			profiles: new Map(),
			presets: [],
			dynamicProviders: [],
			retainedProfiles: [],
			retainedPresets: [],
			disabled: true,
			pinnedRevision: control.pinnedRevision,
		};
		acceptedRegistryStatusSnapshot.set(result, {
			disabled: true,
			pinnedRevision: control.pinnedRevision,
			cacheHealth: "empty",
		});
		return result;
	}
	try {
		const recovery = recoverStateCopiesSync(agentDir, effectiveTrustedKeys(dependencies, agentDir), {
			allowVerifiedBackupForUnreadablePrimary: true,
			allowLegacyCheckpointRecovery: true,
			deferBackupIfPrimaryVerified: true,
			pinnedRevision: control.pinnedRevision,
		});
		return acceptedRegistryFromState(agentDir, dependencies, control, recovery.state, recovery.primaryUnreadable);
	} catch (error) {
		return {
			profiles: new Map(),
			presets: [],
			dynamicProviders: [],
			retainedProfiles: [],
			retainedPresets: [],
			error: safeError(error),
			disabled: false,
			pinnedRevision: control.pinnedRevision,
		};
	}
}

export function loadAcceptedModelPresetProfiles(
	agentDir = getAgentDir(),
	dependencies: Omit<ModelPresetRegistryDependencies, "agentDir"> = {},
): AcceptedModelPresetRegistry {
	return loadAcceptedModelPresetRegistry(agentDir, dependencies);
}

export function loadEffectiveModelProfiles(
	userProfiles: ModelsConfig["profiles"] | undefined,
	agentDir = getAgentDir(),
	dependencies: Omit<ModelPresetRegistryDependencies, "agentDir"> = {},
): Map<string, ModelProfileDefinition> {
	const accepted = loadAcceptedModelPresetRegistry(agentDir, dependencies);
	return mergeModelProfiles(userProfiles, accepted.profiles);
}

async function readBoundedResponse(response: Response, maxBytes: number, description: string): Promise<Uint8Array> {
	const declaredLength = response.headers.get("content-length");
	if (declaredLength !== null && Number(declaredLength) > maxBytes)
		throw new Error(`${description} exceeds the byte limit.`);
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw new Error(`${description} exceeds the byte limit.`);
		}
		chunks.push(value);
	}
	const result = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return result;
}

async function boundedFetch(
	url: URL,
	maxBytes: number,
	dependencies: ModelPresetRegistryDependencies,
	headers: Record<string, string> = {},
): Promise<{ response: Response; bytes?: Uint8Array }> {
	assertHttpsUrl(url.href, "Registry URL");
	const controller = new AbortController();
	const timeout = setTimeout(
		() => controller.abort(new Error("Registry request timed out.")),
		dependencies.timeoutMs ?? MODEL_PRESET_REGISTRY_FETCH_TIMEOUT_MS,
	);
	try {
		const response = await (dependencies.fetch ?? fetch)(url.href, {
			method: "GET",
			headers,
			redirect: "error",
			credentials: "omit",
			signal: controller.signal,
		});
		if (response.url && assertHttpsUrl(response.url, "Registry response URL").href !== url.href)
			throw new Error("Registry response URL changed unexpectedly.");
		if (response.status === 304) return { response };
		if (!response.ok) throw new Error(`Registry request failed with HTTP ${response.status}.`);
		return { response, bytes: await readBoundedResponse(response, maxBytes, descriptionForUrl(url)) };
	} finally {
		clearTimeout(timeout);
	}
}
function descriptionForUrl(url: URL): string {
	return `Registry ${path.posix.basename(url.pathname) || "response"}`;
}

interface RetainedRegistryEntries {
	retainedProfiles: ModelPresetRegistryProfiles["profiles"];
	retainedPresets: ModelPresetRegistryPresets["presets"];
	retainedDynamicProviders: string[];
}

interface RegistryStateCandidate {
	retained: RetainedRegistryEntries;
	nextState: RegistryState;
}

function retainRemoved(
	previous: AcceptedGeneration | undefined,
	profiles: ModelPresetRegistryProfiles,
	presets: ModelPresetRegistryPresets,
): RetainedRegistryEntries {
	if (!previous) return { retainedProfiles: [], retainedPresets: [], retainedDynamicProviders: [] };
	const nextProfiles = new Set(profiles.profiles.map(profile => profile.id));
	const previousProfilesById = new Map(
		[...previous.retainedProfiles, ...previous.profiles.profiles].map(profile => [profile.id, profile]),
	);
	const nextProfilesById = new Map(profiles.profiles.map(profile => [profile.id, profile]));
	const retainedProfiles = [...previousProfilesById.values()].filter(profile => !nextProfiles.has(profile.id));
	const previousPresetSelectors = new Set(
		[...previous.retainedPresets, ...previous.presets.presets].flatMap(preset => [
			`${preset.provider}/${preset.id}`,
			preset.id,
		]),
	);
	const retainedSelectors = new Set<string>();
	const retainedSelectorProviders = new Set<string>();
	const profilesWhosePreviousSelectorsMustRemain = [
		...retainedProfiles,
		...previous.profiles.profiles.filter(profile => {
			const replacement = nextProfilesById.get(profile.id);
			return (
				replacement !== undefined &&
				canonicalModelPresetRegistryJson(replacement.roleBindings) !==
					canonicalModelPresetRegistryJson(profile.roleBindings)
			);
		}),
	];
	for (const profile of profilesWhosePreviousSelectorsMustRemain) {
		for (const binding of Object.values(profile.roleBindings)) {
			for (const selector of Array.isArray(binding) ? binding : [binding]) {
				const identities = selectorIdentityCandidates(selector);
				const retentionIdentities =
					identities.length === 2 && previousPresetSelectors.has(identities[0]!)
						? [identities[0]!]
						: [identities[identities.length - 1]!];
				for (const identity of retentionIdentities) {
					retainedSelectors.add(identity);
					const slash = identity.indexOf("/");
					if (slash >= 0) retainedSelectorProviders.add(identity.slice(0, slash));
				}
			}
		}
	}
	for (const preset of previous.retainedPresets) retainedSelectors.add(`${preset.provider}/${preset.id}`);
	const nextPresets = new Set(presets.presets.map(preset => `${preset.provider}\u0000${preset.id}`));
	const previousPresetsByKey = new Map(
		[...previous.retainedPresets, ...previous.presets.presets].map(preset => [
			`${preset.provider}\u0000${preset.id}`,
			preset,
		]),
	);
	return {
		retainedProfiles,
		retainedDynamicProviders: [
			...new Set([...previous.retainedDynamicProviders, ...previous.profiles.dynamicProviders]),
		].filter(provider => !profiles.dynamicProviders.includes(provider) && retainedSelectorProviders.has(provider)),
		retainedPresets: [...previousPresetsByKey.entries()]
			.filter(([key, preset]) => {
				if (nextPresets.has(key)) return false;
				return retainedSelectors.has(`${preset.provider}/${preset.id}`) || retainedSelectors.has(preset.id);
			})
			.map(([, preset]) => preset),
	};
}

function validateStateGenerations(
	state: RegistryState,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
): void {
	const byRevision = new Map<number, AcceptedGeneration>();
	for (const generation of state.history) {
		const revision = generation.manifest.signed.registryRevision;
		if (byRevision.has(revision)) throw new Error(`Registry history contains duplicate revision ${revision}.`);
		byRevision.set(revision, generation);
	}
	const highestHistoryRevision = [...byRevision.keys()].reduce((highest, revision) => Math.max(highest, revision), 0);
	if (state.activeRevision !== undefined && !byRevision.has(state.activeRevision))
		throw new Error(`Registry selected revision ${state.activeRevision} is missing from accepted history.`);
	if (state.activeRevision !== undefined && byRevision.get(state.activeRevision)?.revoked)
		throw new Error(`Registry selected revision ${state.activeRevision} is revoked.`);
	if (state.highestSeenRevision === undefined) {
		if (highestHistoryRevision > 0 || state.highestSeenManifestSha256 !== undefined)
			throw new Error("Registry highest-seen manifest checkpoint is incomplete.");
	} else {
		if (state.highestSeenManifestSha256 === undefined)
			throw new Error("Registry highest-seen manifest checkpoint is incomplete.");
		if (state.highestSeenRevision < highestHistoryRevision)
			throw new Error("Registry highest-seen revision is older than accepted history.");
		const checkpoint = byRevision.get(state.highestSeenRevision);
		if (!checkpoint || checkpoint.manifestSha256 !== state.highestSeenManifestSha256)
			throw new Error("Registry highest-seen manifest checkpoint is not bound to accepted history.");
	}
	const validated = new Set<number>();
	const visiting = new Set<number>();
	const visit = (generation: AcceptedGeneration, ancestryDepth = 0): void => {
		if (ancestryDepth > MODEL_PRESET_REGISTRY_MAX_RETENTION_ANCESTRY)
			throw new Error("Registry retained provenance ancestry exceeds its bound.");
		const revision = generation.manifest.signed.registryRevision;
		if (validated.has(revision)) return;
		if (visiting.has(revision)) throw new Error("Registry retained provenance contains a cycle.");
		visiting.add(revision);
		validateGeneration(generation, trustedKeys, generation.revoked === true);
		if (generation.revoked && !trustedKeys.get(generation.manifest.signature.keyId)?.revokedAt)
			throw new Error(`Registry revoked generation key is not revoked: ${generation.manifest.signature.keyId}.`);
		const hasRetained =
			generation.retainedProfiles.length > 0 ||
			generation.retainedPresets.length > 0 ||
			generation.retainedDynamicProviders.length > 0;
		if (hasRetained !== (generation.retainedFromRevision !== undefined))
			throw new Error("Registry retained provenance binding is invalid.");
		if (generation.retainedFromRevision !== undefined) {
			const source = byRevision.get(generation.retainedFromRevision);
			if (!source) throw new Error("Registry retained provenance source is missing.");
			if (source.manifest.signed.registryRevision >= revision)
				throw new Error("Registry retained provenance source is not older than its consumer.");
			visit(source, ancestryDepth + 1);
			const expected = retainRemoved(source, generation.profiles, generation.presets);
			if (
				canonicalModelPresetRegistryJson(expected.retainedProfiles) !==
					canonicalModelPresetRegistryJson(generation.retainedProfiles) ||
				canonicalModelPresetRegistryJson(expected.retainedPresets) !==
					canonicalModelPresetRegistryJson(generation.retainedPresets) ||
				canonicalModelPresetRegistryJson(expected.retainedDynamicProviders) !==
					canonicalModelPresetRegistryJson(generation.retainedDynamicProviders)
			)
				throw new Error("Registry retained provenance content is invalid.");
		}
		visiting.delete(revision);
		validated.add(revision);
	};
	for (const generation of state.history) visit(generation);
}

function retainedAncestryDepth(generation: AcceptedGeneration | undefined, state: RegistryState): number {
	if (!generation) return 0;
	const byRevision = new Map(state.history.map(candidate => [candidate.manifest.signed.registryRevision, candidate]));
	let depth = 0;
	let current: AcceptedGeneration | undefined = generation;
	const seen = new Set<number>();
	while (current?.retainedFromRevision !== undefined) {
		if (seen.has(current.retainedFromRevision)) return MODEL_PRESET_REGISTRY_MAX_RETENTION_ANCESTRY + 1;
		seen.add(current.retainedFromRevision);
		depth++;
		current = byRevision.get(current.retainedFromRevision);
	}
	return depth;
}

function withoutRetainedEntries(generation: AcceptedGeneration): AcceptedGeneration {
	return {
		...generation,
		retainedProfiles: [],
		retainedPresets: [],
		retainedDynamicProviders: [],
		retainedFromRevision: undefined,
	};
}

function recoverLatestVerifiedGeneration(
	state: RegistryState,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
): AcceptedGeneration | undefined {
	let latest: AcceptedGeneration | undefined;
	for (const generation of state.history) {
		try {
			const verified = validateGeneration(generation, trustedKeys);
			if (!latest || verified.manifest.signed.registryRevision > latest.manifest.signed.registryRevision)
				latest = verified;
		} catch {
			// A recovery checkpoint must come from a complete, independently verified generation.
		}
	}
	return latest;
}

function recoverRevokedGenerations(
	state: RegistryState,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
): AcceptedGeneration[] {
	const generations = new Map<number, AcceptedGeneration>();
	for (const generation of state.history) {
		const key = trustedKeys.get(generation.manifest.signature.keyId);
		if (!key?.revokedAt) continue;
		try {
			const verified = validateGeneration(generation, trustedKeys, true);
			generations.set(verified.manifest.signed.registryRevision, { ...verified, revoked: true });
		} catch {
			// A revoked generation can be retained only when its signed content and bindings remain intact.
		}
	}
	return [...generations.values()].sort(
		(left, right) => right.manifest.signed.registryRevision - left.manifest.signed.registryRevision,
	);
}

function recoveryStateFromGeneration(
	generation: AcceptedGeneration | undefined,
	revokedHistory: readonly AcceptedGeneration[] = [],
	priorState?: RegistryState,
): RegistryState {
	const history = [...(generation ? [generation] : []), ...revokedHistory].sort(
		(left, right) => right.manifest.signed.registryRevision - left.manifest.signed.registryRevision,
	);
	const activeRevision = generation?.manifest.signed.registryRevision;
	const priorFloor = priorState?.highestSeenRevision;
	const priorFloorGeneration =
		priorFloor === undefined
			? undefined
			: history.find(
					item =>
						item.manifest.signed.registryRevision === priorFloor &&
						item.manifestSha256 === priorState?.highestSeenManifestSha256 &&
						item.revoked === true,
				);
	const floor =
		priorFloorGeneration && (priorFloor ?? 0) > (activeRevision ?? 0)
			? priorFloorGeneration
			: generation
				? { manifest: generation.manifest, manifestSha256: generation.manifestSha256 }
				: priorFloorGeneration;
	const boundedHistory = history.slice(0, MODEL_PRESET_REGISTRY_MAX_HISTORY);
	if (priorFloor !== undefined && !priorFloorGeneration && priorFloor > (activeRevision ?? 0)) {
		return {
			version: 1,
			activeRevision,
			highestSeenRevision: priorFloor,
			highestSeenManifestSha256: priorState?.highestSeenManifestSha256,
			history: boundedHistory,
		};
	}
	if (
		floor &&
		!boundedHistory.some(item => item.manifest.signed.registryRevision === floor.manifest.signed.registryRevision)
	)
		boundedHistory.push(
			history.find(item => item.manifest.signed.registryRevision === floor.manifest.signed.registryRevision)!,
		);
	if (!floor) return { version: 1, history: boundedHistory };
	return {
		version: 1,
		activeRevision,
		highestSeenRevision: floor.manifest.signed.registryRevision,
		highestSeenManifestSha256: floor.manifestSha256,
		history: boundedHistory,
	};
}

function recoverStateForRead(
	state: RegistryState,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
): RegistryState {
	try {
		validateStateGenerations(state, trustedKeys);
		return state;
	} catch (error) {
		const hasRevokedGeneration = state.history.some(
			generation => trustedKeys.get(generation.manifest.signature.keyId)?.revokedAt !== undefined,
		);
		if (!hasRevokedGeneration) throw error;
		const recovered = recoveryStateFromGeneration(
			recoverLatestVerifiedGeneration(state, trustedKeys),
			recoverRevokedGenerations(state, trustedKeys),
			state,
		);
		validateStateGenerations(recovered, trustedKeys);
		return recovered;
	}
}

function preserveRawStateFloor(state: RegistryState, copies: readonly ParsedRegistryState[]): RegistryState {
	const rawFloors = copies
		.map(copy => copy.state)
		.filter(
			(candidate): candidate is RegistryState =>
				candidate !== undefined && candidate.highestSeenRevision !== undefined,
		)
		.sort((left, right) => (right.highestSeenRevision ?? 0) - (left.highestSeenRevision ?? 0));
	const rawFloor = rawFloors[0];
	if (
		rawFloor?.highestSeenRevision !== undefined &&
		(rawFloor.highestSeenRevision > (state.highestSeenRevision ?? 0) || state.highestSeenRevision === undefined)
	)
		return {
			...state,
			highestSeenRevision: rawFloor.highestSeenRevision,
			highestSeenManifestSha256: rawFloor.highestSeenManifestSha256,
		};
	return state;
}

async function writeFailureDiagnostic(
	paths: { failure: string },
	error: unknown,
	now: Date,
	canWrite: () => boolean = () => true,
): Promise<void> {
	if (!canWrite()) return;
	await writeAtomicJson(paths.failure, {
		version: 1,
		lastCheckedAt: now.toISOString(),
		lastError: safeError(error),
	});
}

function readFailureDiagnostic(agentDir: string): string | undefined {
	try {
		const value = readJsonSync(registryPaths(agentDir).failure);
		if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
		const diagnostic = value as { version?: unknown; lastError?: unknown };
		if (diagnostic.version !== 1 || typeof diagnostic.lastError !== "string") return undefined;
		return safeError(diagnostic.lastError);
	} catch {
		return undefined;
	}
}

async function recordFailure(
	agentDir: string,
	error: unknown,
	now: Date,
	trustedKeys: ReadonlyMap<string, ModelPresetRegistryTrustedKey>,
	canWrite: () => boolean = () => true,
): Promise<void> {
	if (!canWrite()) return;
	const paths = registryPaths(agentDir);
	const writeFailure = async (): Promise<void> => {
		await writeFailureDiagnostic(paths, error, now, canWrite);
	};
	await withFileLock(
		paths.transaction,
		async () => {
			if (!canWrite()) return;
			let control: RegistryControl = { version: 1, disabled: false };
			let controlIsValid = true;
			try {
				control = loadControlSync(agentDir);
			} catch {
				controlIsValid = false;
			}
			const copies = [readParsedStateSync(paths.state), readParsedStateSync(paths.backup)];
			// Do not rewrite a detached signed checkpoint from a diagnostics-only recovery.
			if (
				copies.some(copy => copy.state?.legacyCheckpointManifest !== undefined) ||
				!copies.some(copy => copy.present)
			) {
				await writeFailure();
				return;
			}
			let recovery: RegistryStateRecovery | undefined;
			try {
				recovery = recoverStateCopiesSync(agentDir, trustedKeys, {
					allowInvalidPrimaryFallback: true,
					allowUnreadablePrimaryFallback: true,
				});
			} catch {
				// Never replace a copy that could not be independently read. Keep the
				// failure diagnostic separate so a later refresh remains fail-closed.
				if (copies.some(copy => copy.error !== undefined)) {
					await writeFailure();
					return;
				}
				const backupEvidence = inspectStateEvidence(copies[1], trustedKeys);
				if (backupEvidence?.fullyVerified) {
					recovery = {
						state: backupEvidence.state,
						stateIsVerified: true,
						highestSeenRevision: backupEvidence.floor?.revision,
						highestSeenManifestSha256: backupEvidence.floor?.manifestSha256,
						hadInvalidCopy: true,
						firstRun: false,
						primaryUnreadable: false,
					};
				}
			}
			if (!recovery) {
				const primaryEvidence = inspectStateEvidence(copies[0], trustedKeys);
				if (primaryEvidence && (!primaryEvidence.allGenerationsVerified || primaryEvidence.duplicateRevision)) {
					await writeFailure();
					return;
				}
			}
			const backupEvidence = inspectStateEvidence(copies[1], trustedKeys);
			if (recovery?.hadInvalidCopy && backupEvidence?.fullyVerified) {
				recovery = {
					...recovery,
					state: backupEvidence.state,
					highestSeenRevision: backupEvidence.floor?.revision,
					highestSeenManifestSha256: backupEvidence.floor?.manifestSha256,
				};
			}
			let state = recovery?.state ?? copies.find(copy => copy.state)?.state;
			if (!state) {
				await writeFailure();
				return;
			}
			if (recovery?.firstRun) {
				await writeFailure();
				return;
			}
			state = preserveRawStateFloor(state, copies);
			const failedState = {
				...state,
				lastCheckedAt: now.toISOString(),
				lastError: safeError(error),
			};
			await writeRegistryState(paths, failedState, canWrite);
			if (recovery?.hadInvalidCopy || !controlIsValid || !recovery) {
				// An unreadable control file cannot safely preserve a stale pin or disablement.
				if (canWrite())
					await writeAtomicJson(
						paths.control,
						controlIsValid ? { ...control, pinnedRevision: undefined } : { version: 1, disabled: false },
					);
			}
		},
		{ retries: 20, retryDelayMs: 50, staleMs: 30_000 },
	);
}

class RefreshCancelledError extends Error {
	constructor() {
		super("Model preset registry refresh was cancelled.");
		this.name = "RefreshCancelledError";
	}
}

function isRefreshCancelled(error: unknown): boolean {
	return error instanceof RefreshCancelledError;
}

interface RefreshFlightConsumer {
	cancelled: boolean;
}

interface RefreshFlight {
	promise: Promise<ModelPresetRegistryRefreshResult>;
	consumers: Set<RefreshFlightConsumer>;
}

const refreshSingleFlight = new Map<string, RefreshFlight>();
const registryChangeListeners = new Map<string, Set<() => void>>();
const refreshDependencyIds = new WeakMap<object, number>();
let nextRefreshDependencyId = 1;

function subscribeRegistryChanges(agentDir: string, listener: () => void): () => void {
	let listeners = registryChangeListeners.get(agentDir);
	if (!listeners) {
		listeners = new Set();
		registryChangeListeners.set(agentDir, listeners);
	}
	listeners.add(listener);
	return () => {
		listeners?.delete(listener);
		if (listeners?.size === 0) registryChangeListeners.delete(agentDir);
	};
}

function notifyRegistryChanges(agentDir: string): void {
	for (const listener of registryChangeListeners.get(agentDir) ?? []) listener();
}

function refreshDependencyId(value: object): number {
	const existing = refreshDependencyIds.get(value);
	if (existing !== undefined) return existing;
	const id = nextRefreshDependencyId++;
	refreshDependencyIds.set(value, id);
	return id;
}

function refreshSingleFlightKey(dependencies: ModelPresetRegistryDependencies, agentDir: string): string {
	const trustedKeys = getModelPresetRegistryTestTrustedKeys(agentDir) ?? MODEL_PRESET_REGISTRY_TRUSTED_KEYS;
	return [
		agentDir,
		effectiveManifestUrl(dependencies),
		refreshDependencyId((dependencies.fetch ?? fetch) as object),
		refreshDependencyId(trustedKeys as object),
		dependencies.now ? refreshDependencyId(dependencies.now) : 0,
		modelPresetRegistryTestUrlsAllowed(agentDir) ? 1 : 0,
		dependencies.timeoutMs ?? "",
		dependencies.maxManifestBytes ?? "",
		dependencies.maxSnapshotBytes ?? "",
		dependencies.maxProfilesBytes ?? "",
		dependencies.maxPresetsBytes ?? "",
		dependencies.maxStateBytes ?? "",
		dependencies.knownManifestSha256 ?? "",
	].join("\u0000");
}

export async function refreshModelPresetRegistry(
	dependencies: ModelPresetRegistryDependencies = {},
): Promise<ModelPresetRegistryRefreshResult> {
	return getRefreshFlight(dependencies).promise;
}

function refreshCanWrite(flight: RefreshFlight): boolean {
	for (const consumer of flight.consumers) {
		if (!consumer.cancelled) return true;
	}
	return false;
}

function attachRefreshFlightConsumer(flight: RefreshFlight, consumer: RefreshFlightConsumer): void {
	flight.consumers.add(consumer);
	void flight.promise.then(
		() => flight.consumers.delete(consumer),
		() => flight.consumers.delete(consumer),
	);
}

function getRefreshFlight(
	dependencies: ModelPresetRegistryDependencies,
	consumer?: RefreshFlightConsumer,
): RefreshFlight {
	const agentDir = effectiveAgentDir(dependencies);
	const flightKey = refreshSingleFlightKey(dependencies, agentDir);
	const existing = refreshSingleFlight.get(flightKey);
	if (existing) {
		if (consumer) attachRefreshFlightConsumer(existing, consumer);
		return existing;
	}
	const flight: RefreshFlight = {
		promise: undefined as unknown as Promise<ModelPresetRegistryRefreshResult>,
		consumers: new Set<RefreshFlightConsumer>(),
	};
	if (consumer) flight.consumers.add(consumer);
	else flight.consumers.add({ cancelled: false });
	const promise = refreshModelPresetRegistryInner({ ...dependencies, agentDir }, () =>
		refreshCanWrite(flight),
	).finally(() => {
		if (refreshSingleFlight.get(flightKey) === flight) refreshSingleFlight.delete(flightKey);
		flight.consumers.clear();
	});
	flight.promise = promise;
	refreshSingleFlight.set(flightKey, flight);
	return flight;
}

async function refreshModelPresetRegistryInner(
	dependencies: ModelPresetRegistryDependencies & { agentDir: string },
	canWrite: () => boolean = () => true,
): Promise<ModelPresetRegistryRefreshResult> {
	const { agentDir } = dependencies;
	const paths = registryPaths(agentDir);
	const now = (dependencies.now ?? (() => new Date()))();
	const ensureWritable = (): void => {
		if (!canWrite()) throw new RefreshCancelledError();
	};
	try {
		return await withFileLock(
			paths.transaction,
			async () => {
				if (environmentDisabled()) return { status: "disabled", revision: undefined } as const;
				const allowTestUrls = modelPresetRegistryTestUrlsAllowed(agentDir);
				let control = loadControlSync(agentDir);
				if (control.disabled || environmentDisabled())
					return { status: "disabled", revision: control.pinnedRevision };
				const trustedKeys = effectiveTrustedKeys(dependencies);
				let stateRecovery: RegistryStateRecovery;
				try {
					stateRecovery = recoverStateCopiesSync(agentDir, trustedKeys, {
						allowInvalidPrimaryFallback: true,
						allowUnreadablePrimaryFallback: true,
						allowLegacyCheckpointRecovery: true,
					});
				} catch (error) {
					ensureWritable();
					if (!(await quarantineUnreadableStateCopies(paths, now))) throw error;
					stateRecovery = {
						state: { version: 1, history: [] },
						stateIsVerified: true,
						hadInvalidCopy: false,
						firstRun: true,
						primaryUnreadable: false,
					};
				}
				const state = stateRecovery.state;
				const stateIsVerified = stateRecovery.stateIsVerified;
				const usableState: RegistryState = state;
				const controlPinnedGeneration =
					control.pinnedRevision === undefined
						? undefined
						: usableState.history.find(item => item.manifest.signed.registryRevision === control.pinnedRevision);
				const staleControlPin =
					control.pinnedRevision !== undefined &&
					(controlPinnedGeneration === undefined || controlPinnedGeneration.revoked === true);
				let controlClearPending = false;
				if (staleControlPin) {
					control = { ...control, pinnedRevision: undefined };
					controlClearPending = true;
				}
				const effectivePinnedRevision =
					stateIsVerified && !stateRecovery.hadInvalidCopy ? control.pinnedRevision : undefined;
				const trustedHighestSeenRevision = stateRecovery.highestSeenRevision;
				const trustedHighestSeenManifestSha256 = stateRecovery.highestSeenManifestSha256;
				const latest = usableState.history.reduce<AcceptedGeneration | undefined>(
					(current, item) =>
						item.revoked ||
						(current && item.manifest.signed.registryRevision <= current.manifest.signed.registryRevision)
							? current
							: item,
					undefined,
				);
				const manifestUrl = assertHttpsUrl(effectiveManifestUrl(dependencies), "Registry manifest URL");
				assertRegistryUrl(manifestUrl, manifestUrl, allowTestUrls);
				const manifestResponse = await boundedFetch(
					manifestUrl,
					dependencies.maxManifestBytes ?? MODEL_PRESET_REGISTRY_MAX_MANIFEST_BYTES,
					dependencies,
					latest?.etag && latest.manifestUrl === manifestUrl.href ? { "If-None-Match": latest.etag } : {},
				);
				if (manifestResponse.response.status === 304) {
					const currentRecovery = recoverStateCopiesSync(agentDir, effectiveTrustedKeys(dependencies, agentDir), {
						allowInvalidPrimaryFallback: true,
						allowUnreadablePrimaryFallback: true,
						allowLegacyCheckpointRecovery: true,
					});
					const currentState = currentRecovery.state;
					const currentLatest = currentState.history.reduce<AcceptedGeneration | undefined>(
						(current, item) =>
							item.revoked ||
							(current && item.manifest.signed.registryRevision <= current.manifest.signed.registryRevision)
								? current
								: item,
						undefined,
					);
					if (!currentLatest) throw new Error("Registry returned 304 without a verified cached generation.");
					if (
						currentRecovery.highestSeenRevision !== undefined &&
						(currentState.highestSeenRevision === undefined ||
							currentRecovery.highestSeenRevision > currentState.highestSeenRevision)
					)
						throw new Error(
							"Registry returned 304 without a verified cached generation at the anti-rollback floor.",
						);
					ensureWritable();
					await writeRegistryState(paths, {
						...currentState,
						lastCheckedAt: now.toISOString(),
						lastError: undefined,
					});
					if (controlClearPending) {
						ensureWritable();
						await writeAtomicJson(paths.control, control);
					}
					if (
						!latest ||
						currentLatest.manifest.signed.registryRevision !== latest.manifest.signed.registryRevision ||
						currentLatest.manifestSha256 !== latest.manifestSha256 ||
						(dependencies.knownManifestSha256 !== undefined &&
							currentLatest.manifestSha256 !== dependencies.knownManifestSha256)
					)
						return {
							status: "updated",
							revision: currentLatest.manifest.signed.registryRevision,
							revisionId: currentLatest.manifest.signed.revision,
							manifestSha256: currentLatest.manifestSha256,
							retainedProfiles: currentLatest.retainedProfiles.map(profile => profile.id),
							retainedPresets: currentLatest.retainedPresets.map(preset => `${preset.provider}/${preset.id}`),
						};
					return { status: "not_modified", revision: currentLatest.manifest.signed.registryRevision };
				}
				const manifestBytes = manifestResponse.bytes ?? new Uint8Array();
				const manifest = parseCanonicalDocument(
					manifestBytes,
					"Registry manifest",
					ModelPresetRegistryManifestSchema,
					{ allowManifestSignatureValue: true },
				);
				verifyManifest(manifest, effectiveTrustedKeys(dependencies));
				assertManifestBindings(manifest);
				const manifestSha256 = sha256(manifestBytes);
				if (trustedHighestSeenRevision !== undefined) {
					if (manifest.signed.registryRevision < trustedHighestSeenRevision)
						throw new Error("Registry revision downgrade rejected.");
					if (
						manifest.signed.registryRevision === trustedHighestSeenRevision &&
						trustedHighestSeenManifestSha256 !== undefined &&
						manifestSha256 !== trustedHighestSeenManifestSha256
					)
						throw new Error("Registry revision equivocation rejected.");
				}
				const snapshotResponse = await boundedFetch(
					descriptorUrl(manifest.signed.snapshot, manifestUrl, allowTestUrls),
					dependencies.maxSnapshotBytes ?? MODEL_PRESET_REGISTRY_MAX_SNAPSHOT_BYTES,
					dependencies,
				);
				const snapshotBytes = snapshotResponse.bytes ?? new Uint8Array();
				assertContentDescriptor(snapshotBytes, manifest.signed.snapshot, "Registry snapshot");
				const snapshot = parseCanonicalDocument(
					snapshotBytes,
					"Registry snapshot",
					ModelPresetRegistrySnapshotSchema,
				);
				assertSnapshotBindings(manifest, snapshot);
				const profilesResponse = await boundedFetch(
					descriptorUrl(manifest.signed.contents.profiles, manifestUrl, allowTestUrls),
					dependencies.maxProfilesBytes ?? MODEL_PRESET_REGISTRY_MAX_PROFILES_BYTES,
					dependencies,
				);
				const profileBytes = profilesResponse.bytes ?? new Uint8Array();
				assertContentDescriptor(profileBytes, manifest.signed.contents.profiles, "Registry profiles");
				const profiles = parseCanonicalDocument(
					profileBytes,
					"Registry profiles",
					ModelPresetRegistryProfilesSchema,
				);
				if (
					profiles.revision !== manifest.signed.revision ||
					profiles.profiles.length !== manifest.signed.contents.profiles.count
				)
					throw new Error("Registry profile identity is invalid.");
				const presetsResponse = await boundedFetch(
					descriptorUrl(manifest.signed.contents.presets, manifestUrl, allowTestUrls),
					dependencies.maxPresetsBytes ?? MODEL_PRESET_REGISTRY_MAX_PRESETS_BYTES,
					dependencies,
				);
				const presetBytes = presetsResponse.bytes ?? new Uint8Array();
				assertContentDescriptor(presetBytes, manifest.signed.contents.presets, "Registry presets");
				const presets = parseCanonicalDocument(presetBytes, "Registry presets", ModelPresetRegistryPresetsSchema);
				if (
					presets.revision !== manifest.signed.revision ||
					presets.presets.length !== manifest.signed.contents.presets.count
				)
					throw new Error("Registry preset identity is invalid.");
				assertProfilePresetReferences(profiles, presets);
				let compactRetention =
					latest !== undefined &&
					manifest.signed.registryRevision > latest.manifest.signed.registryRevision &&
					retainedAncestryDepth(latest, usableState) >= MODEL_PRESET_REGISTRY_MAX_RETENTION_ANCESTRY;
				const latestRevision = latest?.manifest.signed.registryRevision;
				const buildCandidate = (compact: boolean): RegistryStateCandidate => {
					const latestIsSelected = latest !== undefined && effectivePinnedRevision === latestRevision;
					const retentionSource = compact && latest && !latestIsSelected ? withoutRetainedEntries(latest) : latest;
					const retentionSourceWasStripped = retentionSource !== latest;
					const retained = retainRemoved(retentionSource, profiles, presets);
					const hasRetained =
						retained.retainedProfiles.length > 0 ||
						retained.retainedPresets.length > 0 ||
						retained.retainedDynamicProviders.length > 0;
					const generation: AcceptedGeneration = {
						manifest,
						snapshot,
						profiles,
						presets,
						manifestSha256,
						acceptedAt: now.toISOString(),
						etag: manifestResponse.response.headers.get("etag") ?? undefined,
						manifestUrl: manifestUrl.href,
						manifestOrigin: manifestUrl.origin,
						...retained,
						retainedFromRevision: hasRetained
							? latestRevision === manifest.signed.registryRevision
								? latest?.retainedFromRevision
								: latestRevision
							: undefined,
					};
					const protectedRevisions = new Set(
						[effectivePinnedRevision, usableState.activeRevision, generation.retainedFromRevision].filter(
							(revision): revision is number => revision !== undefined,
						),
					);
					const historyByRevision = new Map(
						usableState.history.map(item => [item.manifest.signed.registryRevision, item]),
					);
					const selectedHistory: AcceptedGeneration[] = [];
					const pendingSelectedRevisions = [...protectedRevisions];
					const selectedRevisionSet = new Set<number>();
					for (let index = 0; index < pendingSelectedRevisions.length; index++) {
						const selectedRevision = pendingSelectedRevisions[index]!;
						if (selectedRevisionSet.has(selectedRevision)) continue;
						selectedRevisionSet.add(selectedRevision);
						const selectedGeneration = historyByRevision.get(selectedRevision);
						if (!selectedGeneration) continue;
						const sameAsRetentionSource =
							selectedGeneration.manifest.signed.registryRevision ===
							retentionSource?.manifest.signed.registryRevision;
						if (sameAsRetentionSource && retentionSourceWasStripped) continue;
						if (!sameAsRetentionSource) selectedHistory.push(selectedGeneration);
						if (selectedGeneration.retainedFromRevision !== undefined)
							pendingSelectedRevisions.push(selectedGeneration.retainedFromRevision);
					}
					const priorHistory = compact ? [retentionSource!, ...selectedHistory] : usableState.history;
					const historyCandidates = [
						generation,
						...priorHistory.filter(
							item => item.manifest.signed.registryRevision !== manifest.signed.registryRevision,
						),
					].sort((left, right) => right.manifest.signed.registryRevision - left.manifest.signed.registryRevision);
					const history = historyCandidates.slice(0, MODEL_PRESET_REGISTRY_MAX_HISTORY);
					const pendingProtectedRevisions = [...protectedRevisions];
					for (let index = 0; index < pendingProtectedRevisions.length; index++) {
						const protectedRevision = pendingProtectedRevisions[index]!;
						const protectedGeneration = historyCandidates.find(
							item => item.manifest.signed.registryRevision === protectedRevision,
						);
						if (
							protectedGeneration &&
							!history.some(item => item.manifest.signed.registryRevision === protectedRevision)
						)
							history.push(protectedGeneration);
						if (
							protectedGeneration?.retainedFromRevision !== undefined &&
							!protectedRevisions.has(protectedGeneration.retainedFromRevision)
						) {
							protectedRevisions.add(protectedGeneration.retainedFromRevision);
							pendingProtectedRevisions.push(protectedGeneration.retainedFromRevision);
						}
					}
					return {
						retained,
						nextState: {
							version: 1,
							activeRevision:
								effectivePinnedRevision ??
								(usableState.activeRevision !== undefined &&
								trustedHighestSeenRevision !== undefined &&
								usableState.activeRevision < trustedHighestSeenRevision
									? usableState.activeRevision
									: manifest.signed.registryRevision),
							highestSeenRevision: Math.max(trustedHighestSeenRevision ?? 0, manifest.signed.registryRevision),
							highestSeenManifestSha256: manifestSha256,
							history,
							lastCheckedAt: now.toISOString(),
							lastError: undefined,
						},
					};
				};
				const maxStateBytes = dependencies.maxStateBytes ?? MODEL_PRESET_REGISTRY_MAX_STATE_BYTES;
				let candidate = buildCandidate(compactRetention);
				validateStateGenerations(candidate.nextState, effectiveTrustedKeys(dependencies));
				if (
					serializedJsonByteLength(candidate.nextState) > maxStateBytes &&
					!compactRetention &&
					latest !== undefined &&
					(usableState.activeRevision === undefined || usableState.activeRevision === latestRevision)
				) {
					compactRetention = true;
					candidate = buildCandidate(true);
					validateStateGenerations(candidate.nextState, effectiveTrustedKeys(dependencies));
				}
				if (serializedJsonByteLength(candidate.nextState) > maxStateBytes)
					throw new Error("Registry cache state exceeds its durable size limit.");
				const { nextState, retained } = candidate;
				ensureWritable();
				await writeRegistryState(paths, nextState, canWrite);
				const nextControl =
					stateRecovery.hadInvalidCopy && control.pinnedRevision !== undefined
						? { ...control, pinnedRevision: undefined }
						: control;
				if (controlClearPending || nextControl !== control) {
					ensureWritable();
					await writeAtomicJson(paths.control, nextControl);
				}
				return {
					status: "updated",
					revision: manifest.signed.registryRevision,
					revisionId: manifest.signed.revision,
					manifestSha256,
					retainedProfiles: retained.retainedProfiles.map(profile => profile.id),
					retainedPresets: retained.retainedPresets.map(preset => `${preset.provider}/${preset.id}`),
				};
			},
			{ retries: 20, retryDelayMs: 50, staleMs: 30_000 },
		);
	} catch (error) {
		if (isRefreshCancelled(error)) throw error;
		const redacted = new Error(safeError(error));
		if (canWrite())
			await recordFailure(agentDir, redacted, now, effectiveTrustedKeys(dependencies), canWrite).catch(
				() => undefined,
			);
		throw redacted;
	}
}

export async function setModelPresetRegistryDisabled(
	options: ModelPresetRegistryDependencies & { disabled: boolean },
): Promise<void> {
	const { disabled } = options;
	const agentDir = effectiveAgentDir(options);
	const paths = registryPaths(agentDir);
	await withFileLock(paths.transaction, async () => {
		const current = loadControlSync(agentDir);
		await writeAtomicJson(paths.control, { ...current, disabled });
	});
	notifyRegistryChanges(agentDir);
}

function recoverRegistrySelectionState(agentDir: string, options: ModelPresetRegistryDependencies): RegistryState {
	const recovery = recoverStateCopiesSync(agentDir, effectiveTrustedKeys(options), {
		allowLegacyCheckpointRecovery: true,
	});
	const { state, highestSeenRevision, highestSeenManifestSha256, legacyCheckpointManifest } = recovery;
	if (!recovery.stateIsVerified) throw new Error("Registry cache has no verified history for selection.");
	if (highestSeenRevision === state.highestSeenRevision) return state;
	// The read view is bound to usable history. A write must also carry the signed
	// manifest proving the higher floor, without re-admitting its rejected presets.
	if (!legacyCheckpointManifest || !highestSeenManifestSha256 || highestSeenRevision === undefined)
		throw new Error("Registry legacy checkpoint is missing.");
	return { ...state, highestSeenRevision, highestSeenManifestSha256, legacyCheckpointManifest };
}

export async function setModelPresetRegistryPin(
	options: ModelPresetRegistryDependencies & { revision?: number },
): Promise<void> {
	const { revision } = options;
	const agentDir = effectiveAgentDir(options);
	const paths = registryPaths(agentDir);
	await withFileLock(paths.transaction, async () => {
		let state = recoverRegistrySelectionState(agentDir, options);
		if (revision === undefined) {
			const highest = state.history.reduce(
				(value, item) => (item.revoked ? value : Math.max(value, item.manifest.signed.registryRevision)),
				0,
			);
			state = { ...state, activeRevision: highest || undefined };
		}
		if (revision !== undefined) {
			const generation = state.history.find(item => item.manifest.signed.registryRevision === revision);
			if (!generation) throw new Error(`Cannot pin unaccepted registry revision ${revision}.`);
			if (generation.revoked) throw new Error(`Cannot pin revoked registry revision ${revision}.`);
		}
		const current = loadControlSync(agentDir);
		await writeRegistryState(paths, state);
		await writeAtomicJson(paths.control, { ...current, pinnedRevision: revision });
	});
	notifyRegistryChanges(agentDir);
}

export async function rollbackModelPresetRegistry(
	options: ModelPresetRegistryDependencies & { revision?: number },
): Promise<void> {
	const agentDir = effectiveAgentDir(options);
	const paths = registryPaths(agentDir);
	await withFileLock(paths.transaction, async () => {
		const state = recoverRegistrySelectionState(agentDir, options);
		const control = loadControlSync(agentDir);
		const pinnedGeneration =
			control.pinnedRevision === undefined
				? undefined
				: state.history.find(item => item.manifest.signed.registryRevision === control.pinnedRevision);
		const activeRevision = pinnedGeneration?.revoked
			? state.activeRevision
			: (control.pinnedRevision ?? state.activeRevision);
		const revision =
			options.revision ??
			state.history
				.filter(item => !item.revoked)
				.map(item => item.manifest.signed.registryRevision)
				.filter(candidate => activeRevision === undefined || candidate < activeRevision)
				.sort((left, right) => right - left)[0];
		if (revision === undefined) throw new Error("Registry accepted history has no previous revision.");
		const generation = state.history.find(item => item.manifest.signed.registryRevision === revision);
		if (!generation) throw new Error(`Registry revision ${revision} is not in accepted history.`);
		validateGeneration(generation, effectiveTrustedKeys(options));
		await writeRegistryState(paths, { ...state, activeRevision: revision, lastError: undefined });
		await writeAtomicJson(paths.control, { ...control, pinnedRevision: undefined });
	});
	notifyRegistryChanges(agentDir);
}

export function getModelPresetRegistryStatus(
	dependencies: ModelPresetRegistryDependencies = {},
): ModelPresetRegistryStatus {
	const agentDir = effectiveAgentDir(dependencies);
	if (environmentDisabled())
		return {
			contractVersion: MODEL_PRESET_REGISTRY_CONTRACT_VERSION,
			source: "embedded",
			cacheHealth: "empty",
			disabled: true,
			retainedProfiles: [],
			retainedPresets: [],
			historyRevisions: [],
			profileCount: 0,
			presetCount: 0,
		};
	let control: RegistryControl = { version: 1, disabled: false };
	let state: RegistryState = { version: 1, history: [] };
	let recoveredHighestSeenRevision: number | undefined;
	let cacheHealth: ModelPresetRegistryStatus["cacheHealth"] = "empty";
	let loadError: string | undefined;
	let failureDiagnostic: string | undefined;
	const trustedKeys = effectiveTrustedKeys(dependencies, agentDir);
	try {
		control = loadControlSync(agentDir);
		const recovery = recoverStateCopiesSync(agentDir, trustedKeys, {
			allowVerifiedBackupForUnreadablePrimary: true,
			allowLegacyCheckpointRecovery: true,
		});
		state = recovery.state;
		recoveredHighestSeenRevision = recovery.highestSeenRevision;
		cacheHealth = state.history.length > 0 ? "valid" : "empty";
		if (recovery.primaryUnreadable) {
			// Serving the verified backup; keep the corrupt-primary diagnostic visible.
			cacheHealth = "corrupt";
			loadError = "Registry primary cache state is unreadable.";
		}
		if (state.history.length === 0 && state.lastError === undefined)
			failureDiagnostic = readFailureDiagnostic(agentDir);
	} catch (error) {
		cacheHealth = "corrupt";
		state = { version: 1, history: [] };
		loadError = safeError(error);
	}
	const disabled = control.disabled || environmentDisabled();
	const pinnedGeneration =
		control.pinnedRevision === undefined
			? undefined
			: state.history.find(item => item.manifest.signed.registryRevision === control.pinnedRevision);
	const staleControlPin =
		control.pinnedRevision !== undefined && (pinnedGeneration === undefined || pinnedGeneration.revoked === true);
	const revision = staleControlPin ? state.activeRevision : (control.pinnedRevision ?? state.activeRevision);
	const generation = state.history.find(item => item.manifest.signed.registryRevision === revision);
	let valid: AcceptedGeneration | undefined;
	if (revision !== undefined && !generation) {
		cacheHealth = "corrupt";
		loadError = `Registry selected revision ${revision} is missing from accepted history.`;
	}
	if (generation && !disabled) {
		try {
			valid = validateGeneration(generation, trustedKeys);
		} catch (error) {
			cacheHealth = "corrupt";
			loadError = safeError(error);
		}
	}
	return {
		contractVersion: MODEL_PRESET_REGISTRY_CONTRACT_VERSION,
		source: valid ? "registry" : "embedded",
		cacheHealth,
		activeRevision: valid?.manifest.signed.registryRevision,
		activeRevisionId: valid?.manifest.signed.revision,
		highestSeenRevision:
			recoveredHighestSeenRevision !== undefined &&
			(state.highestSeenRevision === undefined || recoveredHighestSeenRevision > state.highestSeenRevision)
				? recoveredHighestSeenRevision
				: state.highestSeenRevision,
		manifestSha256: valid?.manifestSha256,
		snapshotSha256: valid?.manifest.signed.snapshot.sha256,
		profilesSha256: valid?.manifest.signed.contents.profiles.sha256,
		presetsSha256: valid?.manifest.signed.contents.presets.sha256,
		keyId: valid?.manifest.signature.keyId,
		sourceRevision: valid?.manifest.signed.provenance.sourceRevision,
		acceptedAt: valid?.acceptedAt,
		publishedAt: valid?.manifest.signed.publishedAt,
		lastCheckedAt: state.lastCheckedAt,
		lastError: loadError ?? state.lastError ?? failureDiagnostic,
		disabled,
		pinnedRevision: staleControlPin ? undefined : control.pinnedRevision,
		retainedProfiles: valid?.retainedProfiles.map(profile => profile.id) ?? [],
		retainedPresets: valid?.retainedPresets.map(preset => `${preset.provider}/${preset.id}`) ?? [],
		historyRevisions: state.history
			.map(item => item.manifest.signed.registryRevision)
			.sort((left, right) => right - left),
		profileCount: valid ? valid.profiles.profiles.length + valid.retainedProfiles.length : 0,
		presetCount: valid ? valid.presets.presets.length + valid.retainedPresets.length : 0,
	};
}

const backgroundRefreshFinalizer = new FinalizationRegistry<() => void>(cancel => {
	cancel();
});

export function refreshModelPresetRegistryInBackground(
	dependencies: ModelPresetRegistryDependencies = {},
	onAccepted?: () => void,
): () => Promise<void> {
	if (dependencies.automaticRefresh === false) return async () => {};
	const { initialAcceptedRegistry, owner, ...refreshDependencies } = dependencies;
	const ownerRef = owner !== undefined ? new WeakRef(owner) : undefined;
	const unregisterToken = owner !== undefined ? {} : undefined;
	const agentDir = effectiveAgentDir(refreshDependencies);
	const initialStatus = initialAcceptedRegistry
		? acceptedRegistryStatusSnapshot.get(initialAcceptedRegistry)
		: undefined;
	let status: BackgroundRefreshStatusSnapshot;
	if (initialStatus !== undefined) {
		status = initialStatus;
	} else {
		try {
			status = getModelPresetRegistryStatus({ ...refreshDependencies, agentDir });
		} catch {
			status = {
				cacheHealth: "corrupt",
				disabled: false,
			};
		}
	}
	const lastChecked = status.lastCheckedAt ? Date.parse(status.lastCheckedAt) : 0;
	const now = (refreshDependencies.now ?? (() => new Date()))().getTime();
	const refreshIntervalMs = refreshDependencies.refreshIntervalMs ?? MODEL_PRESET_REGISTRY_REFRESH_INTERVAL_MS;
	const recentAge = Number.isFinite(lastChecked) ? Math.max(0, now - lastChecked) : Number.POSITIVE_INFINITY;
	const initialDelay = status.disabled
		? refreshIntervalMs
		: recentAge < refreshIntervalMs
			? refreshIntervalMs - recentAge
			: (refreshDependencies.startupDelayMs ?? MODEL_PRESET_REGISTRY_STARTUP_DELAY_MS);
	let cancelled = false;
	let disposal: Promise<void> | undefined;
	const consumer: RefreshFlightConsumer = { cancelled: false };
	const pendingFlights = new Set<Promise<ModelPresetRegistryRefreshResult>>();
	let knownManifestSha256 = refreshDependencies.knownManifestSha256 ?? status.manifestSha256;
	let timer: Timer | undefined;
	let unsubscribe: (() => void) | undefined;
	const cancelResources = (): void => {
		if (cancelled) return;
		cancelled = true;
		consumer.cancelled = true;
		unsubscribe?.();
		unsubscribe = undefined;
		if (timer) {
			clearTimeout(timer);
			timer = undefined;
		}
	};
	const isOwnerGone = (): boolean => {
		if (ownerRef !== undefined && ownerRef.deref() === undefined) {
			cancelResources();
			return true;
		}
		return false;
	};
	const publicationFingerprint = (current: BackgroundRefreshStatusSnapshot): string =>
		JSON.stringify({
			disabled: current.disabled,
			pinnedRevision: current.pinnedRevision,
			activeRevision: current.activeRevision,
			manifestSha256: current.manifestSha256,
			cacheHealth: current.cacheHealth,
		});
	let publishedFingerprint = publicationFingerprint(status);
	const publishCurrentStatus = (): void => {
		if (cancelled || isOwnerGone()) return;
		try {
			const currentStatus = getModelPresetRegistryStatus({ ...refreshDependencies, agentDir });
			const currentFingerprint = publicationFingerprint(currentStatus);
			if (currentFingerprint !== publishedFingerprint) {
				publishedFingerprint = currentFingerprint;
				try {
					onAccepted?.();
				} catch {
					// Consumer publication must not make a durable local control mutation fail.
				}
			}
		} catch {
			// The origin refresh below records bounded diagnostics; local publication remains best-effort.
		}
	};
	unsubscribe = subscribeRegistryChanges(agentDir, () => queueMicrotask(publishCurrentStatus));
	const schedule = (delayMs: number): void => {
		if (cancelled || isOwnerGone()) return;
		timer = setTimeout(() => {
			timer = undefined;
			if (cancelled || isOwnerGone()) return;
			const releaseParsedStates = holdParsedStates();
			publishCurrentStatus();
			const flight = getRefreshFlight({ ...refreshDependencies, agentDir, knownManifestSha256 }, consumer);
			pendingFlights.add(flight.promise);
			void flight.promise
				.then(result => {
					if (result.status === "updated") knownManifestSha256 = result.manifestSha256;
					if (!cancelled && !isOwnerGone()) {
						let shouldPublish = false;
						try {
							const nextFingerprint = publicationFingerprint(
								getModelPresetRegistryStatus({ ...refreshDependencies, agentDir }),
							);
							shouldPublish = nextFingerprint !== publishedFingerprint;
							publishedFingerprint = nextFingerprint;
						} catch {
							shouldPublish = result.status === "updated";
						}
						if (shouldPublish) onAccepted?.();
					}
				})
				.catch(() => undefined)
				.finally(() => {
					releaseParsedStates();
					pendingFlights.delete(flight.promise);
					schedule(refreshIntervalMs);
				});
		}, delayMs);
		timer.unref?.();
	};
	if (owner !== undefined && unregisterToken !== undefined) {
		backgroundRefreshFinalizer.register(owner, cancelResources, unregisterToken);
	}
	schedule(initialDelay);
	return () => {
		if (disposal) return disposal;
		if (unregisterToken !== undefined) {
			backgroundRefreshFinalizer.unregister(unregisterToken);
		}
		cancelResources();
		disposal = Promise.allSettled([...pendingFlights]).then(() => undefined);
		return disposal;
	};
}
