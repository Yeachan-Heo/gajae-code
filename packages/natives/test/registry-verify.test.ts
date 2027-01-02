import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import { verifyRegistryStateBytes } from "../native/index.js";

function sha256(text: string): string {
	return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function buildValidState(overrides?: {
	presetCostInput?: number;
	extraPresetField?: Record<string, unknown>;
	tamperPresetDigest?: boolean;
	confusablePreset?: boolean;
	signatureValue?: string;
	signatureKeyId?: string;
	profileDisplayName?: string;
}) {
	const revision = "00000001";
	const presetsDoc = {
		presets: [
			{
				api: "openai-completions",
				...(overrides?.extraPresetField ?? {}),
				contextWindow: 128000,
				cost: {
					cacheRead: 0,
					cacheWrite: 0,
					input: overrides?.presetCostInput ?? 0.19999999999999998,
					output: 0.6,
				},
				id: "alpha-model",
				input: ["text"],
				maxTokens: 8192,
				name: "Alpha Model",
				provider: "acme",
				reasoning: false,
			},
			...(overrides?.confusablePreset
				? [
						{
							api: "openai-completions",
							contextWindow: 128000,
							cost: { cacheRead: 0, cacheWrite: 0, input: 1, output: 1 },
							id: "alpha-model",
							input: ["text"],
							maxTokens: 8192,
							name: "Confusable",
							// Cyrillic 'а' (U+0430) collides with ASCII 'a'
							provider: "аcme",
							reasoning: false,
						},
					]
				: []),
		],
		revision,
		schemaVersion: "1.0.0",
	};
	const profilesDoc = {
		dynamicProviders: [],
		profiles: [
			{
				displayName: overrides?.profileDisplayName ?? "Default",
				id: "default-profile",
				providerGroup: "acme",
				requiredProviders: ["acme"],
				roleBindings: { default: "acme/alpha-model:high" },
			},
		],
		revision,
		schemaVersion: "1.0.0",
	};
	const presetsJson = JSON.stringify(presetsDoc);
	const profilesJson = JSON.stringify(profilesDoc);
	const contents = {
		presets: {
			bytes: Buffer.byteLength(presetsJson, "utf8"),
			count: presetsDoc.presets.length,
			path: `revisions/${revision}/presets.json`,
			sha256: overrides?.tamperPresetDigest ? "0".repeat(64) : sha256(presetsJson),
		},
		profiles: {
			bytes: Buffer.byteLength(profilesJson, "utf8"),
			count: profilesDoc.profiles.length,
			path: `revisions/${revision}/profiles.json`,
			sha256: sha256(profilesJson),
		},
	};
	const compatibility = { consumerContract: { maxVersion: "1.9.9", minVersion: "1.0.0" } };
	const provenance = {
		generatedAt: "2026-01-01T00:00:00.000Z",
		generatedBy: "test",
		sourcePaths: ["packages/ai/src/models.json"],
		sourceRepository: "https://github.com/Yeachan-Heo/gajae-code",
		sourceRevision: "a".repeat(40),
	};
	const snapshotDoc = {
		compatibility,
		contents,
		provenance,
		registryRevision: 1,
		revision,
		schemaVersion: "1.0.0",
	};
	const snapshotJson = JSON.stringify(snapshotDoc);
	const signed = {
		compatibility,
		contents,
		provenance,
		publishedAt: "2026-01-01T00:00:00.000Z",
		registryRevision: 1,
		revision,
		snapshot: {
			bytes: Buffer.byteLength(snapshotJson, "utf8"),
			count: 1,
			path: `revisions/${revision}/snapshot.json`,
			sha256: sha256(snapshotJson),
		},
	};
	const manifest = {
		schemaVersion: "1.0.0",
		signature: {
			algorithm: "Ed25519",
			keyId: overrides?.signatureKeyId ?? "registry-root-2026-01",
			value: overrides?.signatureValue ?? "A".repeat(86) + "==",
		},
		signed,
	};
	const manifestJson = JSON.stringify(manifest);
	return {
		expectedSignedCanonical: JSON.stringify(signed),
		bytes: Buffer.from(
			JSON.stringify({
				version: 1,
				history: [
					{
						manifest,
						snapshot: snapshotDoc,
						profiles: profilesDoc,
						presets: presetsDoc,
						manifestSha256: sha256(manifestJson),
						acceptedAt: "2026-01-01T00:00:00.000Z",
						retainedProfiles: [],
						retainedPresets: [],
						retainedDynamicProviders: [],
					},
				],
			}),
			"utf8",
		),
	};
}

describe("native verifyRegistryStateBytes", () => {
	test("verifies valid state including exact IEEE-754 floats and returns canonical signed JSON", () => {
		const { bytes, expectedSignedCanonical } = buildValidState();
		const result = verifyRegistryStateBytes(bytes);
		expect(result.ok).toBe(true);
		expect(result.generations).toHaveLength(1);
		expect(result.generations[0]?.ok).toBe(true);
		expect(result.generations[0]?.manifestSignedCanonicalJson).toBe(expectedSignedCanonical);
	});

	test("rejects digest mismatch, unsafe fields, and Cyrillic homoglyph confusables", () => {
		const tampered = verifyRegistryStateBytes(buildValidState({ tamperPresetDigest: true }).bytes);
		expect(tampered.generations[0]?.ok).toBe(false);
		expect(tampered.generations[0]?.reason).toBe("presets_descriptor_mismatch");

		const unsafeField = verifyRegistryStateBytes(buildValidState({ extraPresetField: { apiKey: "leak" } }).bytes);
		expect(unsafeField.generations[0]?.ok).toBe(false);
		expect(unsafeField.generations[0]?.reason).toBe("unsafe_field");

		const confusable = verifyRegistryStateBytes(buildValidState({ confusablePreset: true }).bytes);
		expect(confusable.generations[0]?.ok).toBe(false);
		expect(confusable.generations[0]?.reason).toBe("confusable_identity");
	});

	test("exempts secret pattern only at the manifest signature value", () => {
		const secretValue = "AKIA0123456789ABCDEF";
		const accepted = verifyRegistryStateBytes(buildValidState({ signatureValue: secretValue }).bytes);
		expect(accepted.generations[0]?.ok).toBe(true);

		const unsafeProfile = verifyRegistryStateBytes(buildValidState({ profileDisplayName: secretValue }).bytes);
		expect(unsafeProfile.generations[0]?.ok).toBe(false);
		expect(unsafeProfile.generations[0]?.reason).toBe("unsafe_secret");

		const unsafeKeyId = verifyRegistryStateBytes(buildValidState({ signatureKeyId: secretValue }).bytes);
		expect(unsafeKeyId.generations[0]?.ok).toBe(false);
		expect(unsafeKeyId.generations[0]?.reason).toBe("unsafe_secret");
	});
});
