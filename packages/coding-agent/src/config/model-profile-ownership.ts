import { createHash } from "node:crypto";
import * as fsSync from "node:fs";
import * as path from "node:path";
import * as util from "node:util";
import { resolveModelProfileName } from "./model-profile-contract";
import { normalizeModelSelectorValue } from "./model-selector-value";
import type { SettingsAtomicPatch } from "./settings";

const OWNERSHIP_PROJECTION_PATHS = new Set(["modelProfile.ownership", "modelProfile.default"]);

export type ModelProfileOwnershipMarker =
	| { kind: "inherit" }
	| { kind: "cleared" }
	| { kind: "profile"; profile: string };

export interface DurableModelProfileOwnership {
	schemaVersion: 1;
	version: number;
	marker: ModelProfileOwnershipMarker;
}

export interface ModelProfileOwnershipSettings {
	getGlobal(path: "modelProfile.ownership" | "modelProfile.default"): unknown;
}

export interface ModelProfileMaterializationEvidenceSettings {
	getGlobalConfigPath(): string | null;
	getGlobal(path: "modelProfile.roleWrites" | "modelProfile.ownership" | "modelProfile.default"): unknown;
}

export interface DurableModelProfileOwnershipCommit {
	ownership: DurableModelProfileOwnership;
	wrote: boolean;
}

export interface DurableModelProfileOwnershipStore extends ModelProfileOwnershipSettings {
	commitAtomicBatchWithCurrent(
		buildPatches: (
			current: Readonly<Record<string, unknown>>,
		) => Promise<readonly SettingsAtomicPatch[]> | readonly SettingsAtomicPatch[],
	): Promise<unknown>;
}

export const MODEL_PROFILE_OWNERSHIP_ENTRY = "model_profile_ownership";
export const MODEL_PROFILE_ROLE_WRITES_SETTING_PATH = "modelProfile.roleWrites" as const;
export const MAX_MODEL_PROFILE_ROLE_WRITE_GENERATIONS = 256;
export const MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY = "$materializationReceipt";
// The receipt binds its digest to the default-role generation, but that binding only
// proves the writer saw a generation: the generation itself must be persisted so a
// later writer cannot preserve the opaque receipt across a default-role write.
export const MODEL_PROFILE_MATERIALIZATION_RECEIPT_GENERATION_KEY = "$materializationReceiptGeneration";
export const MODEL_PROFILE_ACTIVATION_RECEIPT_KEY = "$activationReceipt";

export type ModelProfileRoleWriteSettingsPath = "modelRoles" | "task.agentModelOverrides";

export interface ModelProfileMaterializationChainSnapshot {
	role?: string;
	entries: readonly string[];
	origin: string;
	identity?: string;
	explicitHead: boolean;
	cleared?: boolean;
}

export interface ConfiguredModelChainEntryLike {
	type?: string;
	id?: string;
	role?: string;
	cleared?: boolean;
}

export interface DurableModelProfileRoleWrites {
	schemaVersion: 1;
	generations: Record<string, number>;
}

export interface DurableModelProfileMaterializationReceipt {
	digest: number;
	defaultRoleGeneration: number;
}

export class InvalidModelProfileRoleWritesError extends Error {
	readonly code = "model_profile_role_writes_invalid";

	constructor() {
		super("Persisted model-profile role-write state is invalid; refusing to infer role write intent.");
		this.name = "InvalidModelProfileRoleWritesError";
	}
}

export function modelProfileRoleWriteKey(settingsPath: ModelProfileRoleWriteSettingsPath, role: string): string {
	return `${settingsPath}:${role}`;
}

function modelProfileRoleNamesFromRecord(value: unknown): string[] {
	if (!value || typeof value !== "object" || Array.isArray(value)) return [];
	return Object.keys(value as Record<string, unknown>);
}

export function modelProfileRoleWriteRolesForValue(
	settingsPath: ModelProfileRoleWriteSettingsPath,
	...values: readonly unknown[]
): Array<readonly [ModelProfileRoleWriteSettingsPath, string]> {
	const roles = new Map<string, readonly [ModelProfileRoleWriteSettingsPath, string]>();
	for (const value of values) {
		for (const role of modelProfileRoleNamesFromRecord(value)) {
			const key = modelProfileRoleWriteKey(settingsPath, role);
			if (!roles.has(key)) roles.set(key, [settingsPath, role]);
		}
	}
	return [...roles.values()];
}

export function modelProfileRoleWriteRolesForPatches(
	current: Readonly<Record<string, unknown>>,
	patches: readonly SettingsAtomicPatch[],
): Array<readonly [ModelProfileRoleWriteSettingsPath, string]> {
	const roles = new Map<string, readonly [ModelProfileRoleWriteSettingsPath, string]>();
	const add = (settingsPath: ModelProfileRoleWriteSettingsPath, role: string) => {
		if (!role) return;
		const key = modelProfileRoleWriteKey(settingsPath, role);
		if (!roles.has(key)) roles.set(key, [settingsPath, role]);
	};
	const addRecord = (settingsPath: ModelProfileRoleWriteSettingsPath, value: unknown) => {
		for (const role of modelProfileRoleNamesFromRecord(value)) add(settingsPath, role);
	};
	for (const patch of patches) {
		const value = patch.op === "set" ? patch.value : undefined;
		if (patch.path === "modelRoles") {
			addRecord("modelRoles", rawValueAtPath(current, "modelRoles"));
			addRecord("modelRoles", value);
		} else if (patch.path === "task.agentModelOverrides") {
			addRecord("task.agentModelOverrides", rawValueAtPath(current, "task.agentModelOverrides"));
			addRecord("task.agentModelOverrides", value);
		} else if (patch.path.startsWith("modelRoles.")) {
			add("modelRoles", patch.path.slice("modelRoles.".length));
		} else if (patch.path.startsWith("task.agentModelOverrides.")) {
			add("task.agentModelOverrides", patch.path.slice("task.agentModelOverrides.".length));
		}
	}
	return [...roles.values()];
}

export function validateDurableModelProfileRoleWrites(value: unknown): DurableModelProfileRoleWrites | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (
		record.schemaVersion !== 1 ||
		Object.keys(record).some(key => key !== "schemaVersion" && key !== "generations") ||
		!record.generations ||
		typeof record.generations !== "object" ||
		Array.isArray(record.generations)
	)
		return undefined;
	const generations: Record<string, number> = {};
	for (const [key, generation] of Object.entries(record.generations as Record<string, unknown>)) {
		if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return undefined;
		generations[key] = generation;
	}
	return { schemaVersion: 1, generations };
}

export function readDurableModelProfileRoleWrites(value: unknown): Record<string, number> {
	if (value === undefined) return {};
	const validated = validateDurableModelProfileRoleWrites(value);
	if (!validated) throw new InvalidModelProfileRoleWritesError();
	const generations = { ...validated.generations };
	delete generations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY];
	delete generations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_GENERATION_KEY];
	delete generations[MODEL_PROFILE_ACTIVATION_RECEIPT_KEY];
	// Strip the retired pre-receipt schema marker from older ledgers.
	delete generations.$receiptSchema;
	return generations;
}

export function readDurableModelProfileRoleWritesFromRaw(
	raw: Readonly<Record<string, unknown>>,
): Record<string, number> {
	return readDurableModelProfileRoleWrites(rawValueAtPath(raw, MODEL_PROFILE_ROLE_WRITES_SETTING_PATH));
}

function readStoredModelProfileMaterializationReceipt(
	value: unknown,
): DurableModelProfileMaterializationReceipt | undefined {
	const generations = validateDurableModelProfileRoleWrites(value)?.generations;
	if (!generations) return undefined;
	const digest = generations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY];
	const defaultRoleGeneration = generations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_GENERATION_KEY];
	if (digest === undefined || defaultRoleGeneration === undefined) return undefined;
	return { digest, defaultRoleGeneration };
}

export function readDurableModelProfileMaterializationReceipt(
	value: unknown,
): DurableModelProfileMaterializationReceipt | undefined {
	const receipt = readStoredModelProfileMaterializationReceipt(value);
	if (!receipt) return undefined;
	const generations = validateDurableModelProfileRoleWrites(value)?.generations;
	if (!generations) return undefined;
	const currentDefaultGeneration = generations[modelProfileRoleWriteKey("modelRoles", "default")] ?? 0;
	return currentDefaultGeneration === receipt.defaultRoleGeneration ? receipt : undefined;
}

function readStoredModelProfileActivationReceiptDigest(value: unknown): number | undefined {
	const digest = validateDurableModelProfileRoleWrites(value)?.generations?.[MODEL_PROFILE_ACTIVATION_RECEIPT_KEY];
	return typeof digest === "number" && Number.isSafeInteger(digest) && digest >= 0 ? digest : undefined;
}

export function readDurableModelProfileActivationReceiptDigest(value: unknown): number | undefined {
	return readStoredModelProfileActivationReceiptDigest(value);
}

export function createModelProfileActivationReceiptDigest(input: {
	sessionId: string | undefined;
	transcriptIdentity: string | undefined;
	previousChainEntryId: string | undefined;
	ownershipVersion: number;
	marker: ModelProfileOwnershipMarker;
	stateFingerprint: string | undefined;
}): number | undefined {
	if (!input.sessionId || input.sessionId.trim() === "") return undefined;
	if (!input.transcriptIdentity || input.transcriptIdentity.trim() === "") return undefined;
	if (!Number.isSafeInteger(input.ownershipVersion) || input.ownershipVersion < 0) return undefined;
	const marker = input.marker.kind === "profile" ? ["profile", input.marker.profile] : [input.marker.kind];
	const payload = JSON.stringify([
		"gjc.model-profile.activation-receipt.v1",
		input.sessionId,
		input.transcriptIdentity,
		input.previousChainEntryId ?? null,
		input.ownershipVersion,
		marker,
		input.stateFingerprint ?? null,
	]);
	const digest = createHash("sha256").update(payload).digest("hex");
	return Number.parseInt(digest.slice(0, 13), 16);
}

/** Attach or replace the durable activation receipt without dropping role-write generations. */
export function attachModelProfileActivationReceipt(
	current: Readonly<Record<string, unknown>> | undefined,
	patches: readonly SettingsAtomicPatch[],
	digest: number | undefined,
): readonly SettingsAtomicPatch[] {
	if (digest === undefined || !Number.isSafeInteger(digest) || digest < 0) return [...patches];
	const roleWritesIndex = patches.findIndex(
		patch => patch.path === MODEL_PROFILE_ROLE_WRITES_SETTING_PATH && patch.op === "set",
	);
	if (roleWritesIndex !== -1) {
		return patches.map((patch, index) => {
			if (index !== roleWritesIndex || patch.op !== "set") return patch;
			const value = patch.value as DurableModelProfileRoleWrites;
			return {
				...patch,
				value: {
					schemaVersion: 1,
					generations: { ...value.generations, [MODEL_PROFILE_ACTIVATION_RECEIPT_KEY]: digest },
				} satisfies DurableModelProfileRoleWrites,
			};
		});
	}
	if (!current) return [...patches];
	const roles = modelProfileRoleWriteRolesForPatches(current, patches);
	const roleWritePatch = buildDurableModelProfileRoleWritePatch(current, roles);
	const rawRoleWrites = rawValueAtPath(current, MODEL_PROFILE_ROLE_WRITES_SETTING_PATH);
	const existingGenerations =
		roleWritePatch?.op === "set"
			? validateDurableModelProfileRoleWrites(roleWritePatch.value)?.generations
			: validateDurableModelProfileRoleWrites(rawRoleWrites)?.generations;
	const generations = { ...(existingGenerations ?? {}), [MODEL_PROFILE_ACTIVATION_RECEIPT_KEY]: digest };
	return [
		...patches,
		{
			path: MODEL_PROFILE_ROLE_WRITES_SETTING_PATH,
			op: "set",
			value: { schemaVersion: 1, generations } satisfies DurableModelProfileRoleWrites,
		},
	];
}

export function readConfiguredModelChainEntryId(
	branch: readonly ConfiguredModelChainEntryLike[],
	role = "default",
): string | undefined {
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index];
		if (entry?.type !== "configured_model_chain") continue;
		if (typeof entry.role !== "string" || entry.role.length === 0 || entry.role !== role) continue;
		if (entry.cleared === true || typeof entry.id !== "string" || entry.id.trim() === "") return undefined;
		return entry.id;
	}
	return undefined;
}

export function buildDurableModelProfileRoleWritePatch(
	current: Readonly<Record<string, unknown>>,
	roles: Iterable<readonly [ModelProfileRoleWriteSettingsPath, string]>,
): SettingsAtomicPatch | undefined {
	const rawRoleWrites = rawValueAtPath(current, MODEL_PROFILE_ROLE_WRITES_SETTING_PATH);
	const generations = readDurableModelProfileRoleWrites(rawRoleWrites);
	const activationReceipt = readStoredModelProfileActivationReceiptDigest(rawRoleWrites);
	const materializationReceipt = readStoredModelProfileMaterializationReceipt(rawRoleWrites);
	let changed = false;
	let defaultRoleWritten = false;
	for (const [settingsPath, role] of roles) {
		if (settingsPath === "modelRoles" && role === "default") defaultRoleWritten = true;
		const key = modelProfileRoleWriteKey(settingsPath, role);
		const next = (generations[key] ?? 0) + 1;
		if (!Number.isSafeInteger(next)) throw new RangeError("Model-profile role-write generation is exhausted.");
		generations[key] = next;
		changed = true;
	}
	if (!changed) return undefined;
	if (Object.keys(generations).length >= MAX_MODEL_PROFILE_ROLE_WRITE_GENERATIONS) {
		// Compact retired entries instead of rejecting valid writes: roles absent from
		// both durable role maps that are not part of this write cannot affect a
		// current baseline's value diff, and retaining them forever grows the ledger
		// with historical custom role keys.
		const activeKeys = new Set<string>();
		for (const role of modelProfileRoleNamesFromRecord(rawValueAtPath(current, "modelRoles"))) {
			activeKeys.add(modelProfileRoleWriteKey("modelRoles", role));
		}
		for (const role of modelProfileRoleNamesFromRecord(rawValueAtPath(current, "task.agentModelOverrides"))) {
			activeKeys.add(modelProfileRoleWriteKey("task.agentModelOverrides", role));
		}
		const touchedKeys = new Set<string>();
		for (const [settingsPath, role] of roles) touchedKeys.add(modelProfileRoleWriteKey(settingsPath, role));
		for (const key of Object.keys(generations)) {
			if (!activeKeys.has(key) && !touchedKeys.has(key)) delete generations[key];
		}
	}
	if (!defaultRoleWritten && materializationReceipt !== undefined) {
		generations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY] = materializationReceipt.digest;
		generations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_GENERATION_KEY] = materializationReceipt.defaultRoleGeneration;
	}
	if (activationReceipt !== undefined) generations[MODEL_PROFILE_ACTIVATION_RECEIPT_KEY] = activationReceipt;
	return {
		path: MODEL_PROFILE_ROLE_WRITES_SETTING_PATH,
		op: "set",
		value: { schemaVersion: 1, generations } satisfies DurableModelProfileRoleWrites,
	};
}

type NormalizedModelProfileMaterializationChain = {
	role: string;
	entries: string[];
	origin: string;
	identity?: string;
	explicitHead: boolean;
	cleared: boolean;
};

function normalizeMaterializationChain(
	chain: ModelProfileMaterializationChainSnapshot,
): NormalizedModelProfileMaterializationChain {
	return {
		role: chain.role ?? "default",
		entries: [...chain.entries],
		origin: chain.origin,
		...(chain.identity !== undefined ? { identity: chain.identity } : {}),
		explicitHead: chain.explicitHead,
		cleared: chain.cleared === true,
	};
}

function normalizeMaterializationChainEntryId(value: string | undefined): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function normalizeMaterializationTranscriptPath(value: string): string {
	try {
		return fsSync.realpathSync(path.resolve(value));
	} catch {
		return path.resolve(value);
	}
}

type ModelProfileMaterializationReceiptDigestVersion = "v1" | "v2";

function modelProfileMaterializationReceiptDigest(
	input: {
		sessionId: string;
		transcriptIdentity: string;
		previousChainEntryId: string | undefined;
		previousChain: ModelProfileMaterializationChainSnapshot;
		committedDefaultEntries: readonly string[];
		ownershipVersion: number;
	},
	version: ModelProfileMaterializationReceiptDigestVersion = "v2",
): number {
	const chain = normalizeMaterializationChain(input.previousChain);
	const payload = JSON.stringify([
		`gjc.model-profile.materialization-receipt.${version}`,
		input.sessionId,
		input.transcriptIdentity,
		input.previousChainEntryId ?? null,
		chain.role,
		chain.entries,
		chain.origin,
		chain.identity ?? null,
		chain.explicitHead,
		chain.cleared,
		normalizeModelSelectorValue(input.committedDefaultEntries),
		input.ownershipVersion,
	]);
	const digest = createHash("sha256").update(payload).digest("hex");
	return Number.parseInt(digest.slice(0, 13), 16);
}

export function createModelProfileMaterializationReceiptDigest(input: {
	sessionId: string | undefined;
	transcriptIdentity?: string;
	previousChainEntryId?: string;
	ownershipVersion: number;
	previousChain: ModelProfileMaterializationChainSnapshot | undefined;
	committedDefaultEntries: readonly string[];
}): number | undefined {
	if (!input.sessionId || input.sessionId.trim() === "") return undefined;
	if (!input.transcriptIdentity || input.transcriptIdentity.trim() === "") return undefined;
	if (!Number.isSafeInteger(input.ownershipVersion) || input.ownershipVersion < 0) return undefined;
	if (!input.previousChain) return undefined;
	const committedDefaultEntries = normalizeModelSelectorValue(input.committedDefaultEntries);
	if (committedDefaultEntries.length === 0) return undefined;
	return modelProfileMaterializationReceiptDigest({
		sessionId: input.sessionId,
		transcriptIdentity: input.transcriptIdentity,
		previousChainEntryId: normalizeMaterializationChainEntryId(input.previousChainEntryId),
		previousChain: input.previousChain,
		committedDefaultEntries,
		ownershipVersion: input.ownershipVersion,
	});
}

function bindModelProfileMaterializationReceiptDigest(digest: number, defaultRoleGeneration: number): number {
	const payload = JSON.stringify([
		"gjc.model-profile.materialization-receipt-generation.v1",
		digest,
		defaultRoleGeneration,
	]);
	const bound = createHash("sha256").update(payload).digest("hex");
	return Number.parseInt(bound.slice(0, 13), 16);
}

export function withModelProfileMaterializationReceiptDigest(
	patch: SettingsAtomicPatch | undefined,
	digest: number | undefined,
): SettingsAtomicPatch | undefined {
	if (patch?.op !== "set" || patch.path !== MODEL_PROFILE_ROLE_WRITES_SETTING_PATH) return patch;
	const value = patch.value as DurableModelProfileRoleWrites;
	const generations = { ...value.generations };
	delete generations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY];
	delete generations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_GENERATION_KEY];
	if (digest !== undefined) {
		if (!Number.isSafeInteger(digest) || digest < 0) return patch;
		const defaultRoleGeneration = generations[modelProfileRoleWriteKey("modelRoles", "default")] ?? 0;
		if (!Number.isSafeInteger(defaultRoleGeneration) || defaultRoleGeneration < 0) return patch;
		generations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY] = bindModelProfileMaterializationReceiptDigest(
			digest,
			defaultRoleGeneration,
		);
		generations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_GENERATION_KEY] = defaultRoleGeneration;
	}
	return { ...patch, value: { schemaVersion: 1, generations } };
}

export function isInterruptedModelProfileMaterialization(input: {
	sessionId: string | undefined;
	transcriptIdentity?: string;
	legacyTranscriptIdentity?: string;
	persistedChain: ModelProfileMaterializationChainSnapshot | undefined;
	persistedChainEntryId?: string;
	ownership: DurableModelProfileOwnership | undefined;
	receiptDigest: DurableModelProfileMaterializationReceipt | undefined;
	currentDefaultEntries: readonly string[];
}): boolean {
	if (!input.sessionId || input.sessionId.trim() === "") return false;
	if (!input.transcriptIdentity || input.transcriptIdentity.trim() === "") return false;
	if (!input.persistedChain) return false;
	const ownership = input.ownership;
	if (ownership?.marker.kind !== "cleared") return false;
	const currentDefaultEntries = normalizeModelSelectorValue(input.currentDefaultEntries);
	if (currentDefaultEntries.length === 0) return false;
	const persisted = normalizeMaterializationChain(input.persistedChain);
	const receiptDigest = input.receiptDigest;
	if (receiptDigest === undefined) return false;
	const digestInput = {
		sessionId: input.sessionId,
		transcriptIdentity: input.transcriptIdentity,
		previousChainEntryId: normalizeMaterializationChainEntryId(input.persistedChainEntryId),
		previousChain: persisted,
		committedDefaultEntries: currentDefaultEntries,
		ownershipVersion: ownership.version,
	};
	const matchesDigest = (version: ModelProfileMaterializationReceiptDigestVersion, transcriptIdentity: string) =>
		bindModelProfileMaterializationReceiptDigest(
			modelProfileMaterializationReceiptDigest({ ...digestInput, transcriptIdentity }, version),
			receiptDigest.defaultRoleGeneration,
		) === receiptDigest.digest;
	// The v2 digest canonicalizes the transcript path and adds its own domain
	// prefix.
	if (matchesDigest("v2", input.transcriptIdentity)) return true;
	// Legacy v1 receipts bound the caller-spelled transcript path because the old
	// producer did not resolve the final basename. We only know the canonical
	// name and the current caller's spelling. A different historical spelling
	// is not stored; never guess it or relax the binding for a copied file.
	const v1TranscriptIdentities = new Set<string>([input.transcriptIdentity]);
	if (
		typeof input.legacyTranscriptIdentity === "string" &&
		input.legacyTranscriptIdentity.trim() !== "" &&
		normalizeMaterializationTranscriptPath(input.legacyTranscriptIdentity) ===
			normalizeMaterializationTranscriptPath(input.transcriptIdentity)
	) {
		v1TranscriptIdentities.add(input.legacyTranscriptIdentity);
	}
	for (const transcriptIdentity of v1TranscriptIdentities) {
		if (matchesDigest("v1", transcriptIdentity)) return true;
	}
	return false;
}

function readDurableModelProfileDefaultEntriesFromRaw(raw: Readonly<Record<string, unknown>>): string[] {
	const value = rawValueAtPath(raw, "modelRoles.default");
	if (typeof value === "string") return normalizeModelSelectorValue(value);
	if (!Array.isArray(value) || !value.every(entry => typeof entry === "string")) return [];
	return normalizeModelSelectorValue(value);
}

/**
 * Re-read the durable materialization evidence and persisted chain from current state.
 * Import and switch paths perform asynchronous work between their initial read and
 * the recovery append; a newer durable default write or chain append during that
 * window invalidates the earlier evidence and must prevent the stale append.
 * Disk-backed settings validate the actual durable snapshot rather than the cached
 * in-memory global state; in-memory settings keep their existing cached behavior.
 */
export function isCurrentInterruptedModelProfileMaterialization(input: {
	settings: ModelProfileMaterializationEvidenceSettings;
	durableSnapshot: Readonly<Record<string, unknown>> | undefined;
	sessionId: string | undefined;
	transcriptIdentity: string | undefined;
	legacyTranscriptIdentity?: string;
	persistedChain: ModelProfileMaterializationChainSnapshot | undefined;
	persistedChainEntryId?: string;
	currentDefaultEntries: readonly string[];
}): boolean {
	const { settings } = input;
	if (settings.getGlobalConfigPath() !== null) {
		const { durableSnapshot } = input;
		if (!durableSnapshot) return false;
		const durableDefaultEntries = readDurableModelProfileDefaultEntriesFromRaw(durableSnapshot);
		const candidateDefaultEntries = normalizeModelSelectorValue(input.currentDefaultEntries);
		if (
			durableDefaultEntries.length !== candidateDefaultEntries.length ||
			!durableDefaultEntries.every((entry, index) => entry === candidateDefaultEntries[index])
		)
			return false;
		const receiptDigest = readDurableModelProfileMaterializationReceipt(
			rawValueAtPath(durableSnapshot, MODEL_PROFILE_ROLE_WRITES_SETTING_PATH),
		);
		if (receiptDigest === undefined) return false;
		let ownership: DurableModelProfileOwnership;
		try {
			ownership = readDurableModelProfileOwnershipFromRaw(durableSnapshot);
		} catch (error) {
			if (error instanceof InvalidModelProfileOwnershipError) return false;
			throw error;
		}
		return isInterruptedModelProfileMaterialization({
			sessionId: input.sessionId,
			transcriptIdentity: input.transcriptIdentity,
			legacyTranscriptIdentity: input.legacyTranscriptIdentity,
			persistedChain: input.persistedChain,
			persistedChainEntryId: input.persistedChainEntryId,
			ownership,
			receiptDigest,
			currentDefaultEntries: durableDefaultEntries,
		});
	}
	const roleWrites = settings.getGlobal("modelProfile.roleWrites");
	const receiptDigest = readDurableModelProfileMaterializationReceipt(roleWrites);
	if (receiptDigest === undefined) return false;
	return isInterruptedModelProfileMaterialization({
		sessionId: input.sessionId,
		transcriptIdentity: input.transcriptIdentity,
		legacyTranscriptIdentity: input.legacyTranscriptIdentity,
		persistedChain: input.persistedChain,
		persistedChainEntryId: input.persistedChainEntryId,
		ownership: readDurableModelProfileOwnership(settings),
		receiptDigest,
		currentDefaultEntries: input.currentDefaultEntries,
	});
}

/** Process-independent evidence that the durable config file changed since a snapshot. */
export function readDurableModelProfileConfigFingerprint(configPath: string | null | undefined): string | undefined {
	if (!configPath) return undefined;
	try {
		const stat = fsSync.statSync(configPath, { bigint: true });
		return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT") return "absent";
		return `error:${code ?? "unknown"}`;
	}
}

export function readSettingsConfigFingerprint(settings: unknown): string | undefined {
	const getter = (settings as { getGlobalConfigPath?: () => string | null } | undefined)?.getGlobalConfigPath;
	if (typeof getter !== "function") return undefined;
	return readDurableModelProfileConfigFingerprint(getter.call(settings));
}

export function readSettingsDurableWriteEpoch(settings: unknown): number | undefined {
	const getter = (settings as { getDurableWriteEpoch?: () => number } | undefined)?.getDurableWriteEpoch;
	if (typeof getter !== "function") return undefined;
	return getter.call(settings);
}

export function readSettingsDurableWriteConfigFingerprint(settings: unknown): string | undefined {
	const getter = (settings as { getDurableWriteConfigFingerprint?: () => string | undefined } | undefined)
		?.getDurableWriteConfigFingerprint;
	if (typeof getter !== "function") return undefined;
	return getter.call(settings);
}

/**
 * Rebuild the shared role-write record during rollback from the current durable
 * state so generations written by unrelated roles survive. Only the generation
 * keys selected by the rolled-back write are compared and restored; a change to
 * any of those keys still vetoes rollback.
 */
export function buildDurableModelProfileRoleWriteRestorePatch(
	current: Readonly<Record<string, unknown>>,
	selectedGenerations: Readonly<Record<string, number>>,
	changedGenerations: ReadonlyMap<string, number | undefined>,
	previousRecordExisted: boolean,
): SettingsAtomicPatch {
	const rawRoleWrites = rawValueAtPath(current, MODEL_PROFILE_ROLE_WRITES_SETTING_PATH);
	const currentGenerations = readDurableModelProfileRoleWrites(rawRoleWrites);
	const materializationReceipt = readStoredModelProfileMaterializationReceipt(rawRoleWrites);
	const defaultRoleKey = modelProfileRoleWriteKey("modelRoles", "default");
	const defaultRoleRestored = changedGenerations.has(defaultRoleKey);
	for (const key of changedGenerations.keys()) {
		if (currentGenerations[key] !== selectedGenerations[key]) {
			throw new Error("A newer owner or default selection prevented durable recovery");
		}
	}
	const restoredGenerations = { ...currentGenerations };
	for (const [key, previousGeneration] of changedGenerations) {
		if (previousGeneration === undefined) delete restoredGenerations[key];
		else restoredGenerations[key] = previousGeneration;
	}
	if (!defaultRoleRestored && materializationReceipt !== undefined) {
		restoredGenerations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY] = materializationReceipt.digest;
		restoredGenerations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_GENERATION_KEY] =
			materializationReceipt.defaultRoleGeneration;
	}
	if (!previousRecordExisted && Object.keys(restoredGenerations).length === 0) {
		return { path: MODEL_PROFILE_ROLE_WRITES_SETTING_PATH, op: "unset" };
	}
	return {
		path: MODEL_PROFILE_ROLE_WRITES_SETTING_PATH,
		op: "set",
		value: { schemaVersion: 1, generations: restoredGenerations } satisfies DurableModelProfileRoleWrites,
	};
}

export function validateModelProfileOwnershipMarker(value: unknown): ModelProfileOwnershipMarker | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const marker = value as Record<string, unknown>;
	if (marker.kind === "inherit" || marker.kind === "cleared") {
		return Object.keys(marker).length === 1 ? { kind: marker.kind } : undefined;
	}
	if (marker.kind === "profile" && typeof marker.profile === "string" && marker.profile.trim() !== "") {
		return Object.keys(marker).length === 2 ? { kind: "profile", profile: marker.profile } : undefined;
	}
	return undefined;
}

export function validateDurableModelProfileOwnership(value: unknown): DurableModelProfileOwnership | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const marker = validateModelProfileOwnershipMarker(record.marker);
	if (
		record.schemaVersion !== 1 ||
		!Number.isSafeInteger(record.version) ||
		(record.version as number) < 0 ||
		!marker ||
		Object.keys(record).some(key => !["schemaVersion", "version", "marker"].includes(key))
	) {
		return undefined;
	}
	return { schemaVersion: 1, version: record.version as number, marker };
}

function markersEqual(left: ModelProfileOwnershipMarker, right: ModelProfileOwnershipMarker): boolean {
	if (left.kind !== right.kind) return false;
	return left.kind !== "profile" || (right.kind === "profile" && left.profile === right.profile);
}

function rawValueAtPath(raw: Readonly<Record<string, unknown>>, path: string): unknown {
	const dotted = raw[path];
	if (dotted !== undefined) return dotted;
	let current: unknown = raw;
	for (const segment of path.split(".")) {
		if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

function extraPatchesAlreadyApplied(
	current: Readonly<Record<string, unknown>>,
	patches: readonly SettingsAtomicPatch[],
): boolean {
	return patches.every(patch => {
		const actual = rawValueAtPath(current, patch.path);
		return patch.op === "unset" ? actual === undefined : util.isDeepStrictEqual(actual, patch.value);
	});
}

function assertLegacyDefaultMatchesOwnership(marker: ModelProfileOwnershipMarker, legacyProfile: unknown): void {
	const expected = marker.kind === "profile" ? marker.profile : undefined;
	if (legacyProfile !== expected) throw new InvalidModelProfileOwnershipError();
}

export class InvalidModelProfileOwnershipError extends Error {
	readonly code = "model_profile_ownership_invalid";

	constructor() {
		super("Persisted model-profile ownership state is invalid; refusing to infer an owner.");
		this.name = "InvalidModelProfileOwnershipError";
	}
}

export class UnresolvedModelProfileOwnershipError extends Error {
	readonly code = "model_profile_unresolved";

	constructor(readonly profileName: string) {
		super(
			`Model profile "${profileName}" is referenced by this session but no longer exists. Choose a replacement profile explicitly.`,
		);
		this.name = "UnresolvedModelProfileOwnershipError";
	}
}

export class ModelProfileReplacementRequiredError extends Error {
	readonly code = "model_profile_replacement_required";

	constructor(readonly profileName: string) {
		super(`Choose a replacement profile before deleting the active profile "${profileName}".`);
		this.name = "ModelProfileReplacementRequiredError";
	}
}

export class ModelProfileOwnershipConflictError extends Error {
	readonly code = "model_profile_ownership_conflict";

	constructor(
		readonly expectedVersion: number,
		readonly actualVersion: number,
		readonly actualMarker?: ModelProfileOwnershipMarker,
	) {
		super(
			`Model-profile ownership changed concurrently (expected version ${expectedVersion}, found ${actualVersion}).`,
		);
		this.name = "ModelProfileOwnershipConflictError";
	}
}

export class ModelProfileApplyCommittedError extends Error {
	readonly code = "model_profile_apply_committed";

	constructor(
		readonly profileName: string,
		readonly committedVersion: number | undefined,
		cause: unknown,
	) {
		super(
			committedVersion === undefined
				? `The session default for "${profileName}" was committed but could not be fully applied. The requesting session is fail-closed.`
				: `Model-profile ownership for "${profileName}" was durably committed at version ${committedVersion}, but could not be applied. The requesting session is fail-closed; the durable version was not compensated.`,
			{ cause },
		);
		this.name = "ModelProfileApplyCommittedError";
	}
}

export interface ProfileOwnershipChangedEvent {
	type: "profile_ownership_changed";
	transitionId: string;
	source: "session" | "durable" | "recovery";
	oldMarker: ModelProfileOwnershipMarker;
	newMarker: ModelProfileOwnershipMarker;
	oldSessionId: string;
	sessionId: string;
	observedDurableVersion: number;
	committedDurableVersion?: number;
	outcome: "committed" | "failed" | "reconciled";
}

export function readDurableModelProfileOwnership(
	settings: ModelProfileOwnershipSettings,
): DurableModelProfileOwnership {
	const configured = settings.getGlobal("modelProfile.ownership");
	if (configured !== undefined) {
		const validated = validateDurableModelProfileOwnership(configured);
		if (!validated) throw new InvalidModelProfileOwnershipError();
		assertLegacyDefaultMatchesOwnership(validated.marker, settings.getGlobal("modelProfile.default"));
		return validated;
	}
	const legacyProfile = settings.getGlobal("modelProfile.default");
	return {
		schemaVersion: 1,
		version: 0,
		marker:
			typeof legacyProfile === "string" && legacyProfile.trim() !== ""
				? { kind: "profile", profile: legacyProfile }
				: { kind: "inherit" },
	};
}

export function readDurableModelProfileOwnershipFromRaw(
	raw: Readonly<Record<string, unknown>>,
): DurableModelProfileOwnership {
	const configured = rawValueAtPath(raw, "modelProfile.ownership");
	if (configured !== undefined) {
		const validated = validateDurableModelProfileOwnership(configured);
		if (!validated) throw new InvalidModelProfileOwnershipError();
		assertLegacyDefaultMatchesOwnership(validated.marker, rawValueAtPath(raw, "modelProfile.default"));
		return validated;
	}
	const legacyProfile = rawValueAtPath(raw, "modelProfile.default");
	return {
		schemaVersion: 1,
		version: 0,
		marker:
			typeof legacyProfile === "string" && legacyProfile.trim() !== ""
				? { kind: "profile", profile: legacyProfile }
				: { kind: "inherit" },
	};
}

export function resolveEffectiveModelProfileMarker(
	sessionMarker: ModelProfileOwnershipMarker | undefined,
	durable: DurableModelProfileOwnership,
): ModelProfileOwnershipMarker {
	const session = sessionMarker ?? { kind: "inherit" as const };
	return session.kind === "inherit" ? durable.marker : session;
}

export function resolveOwnedModelProfileName(
	marker: ModelProfileOwnershipMarker,
	profiles: ReadonlyMap<string, unknown>,
): string | undefined {
	if (marker.kind !== "profile") return undefined;
	const resolvedName = resolveModelProfileName(marker.profile, profiles);
	if (!profiles.has(resolvedName)) throw new UnresolvedModelProfileOwnershipError(marker.profile);
	return resolvedName;
}

export function nextDurableModelProfileOwnership(
	current: DurableModelProfileOwnership,
	marker: ModelProfileOwnershipMarker,
): DurableModelProfileOwnership {
	if (current.version === Number.MAX_SAFE_INTEGER)
		throw new RangeError("Model-profile ownership version is exhausted.");
	return { schemaVersion: 1, version: current.version + 1, marker };
}

export type DurableModelProfileOwnershipExtraPatches =
	| readonly SettingsAtomicPatch[]
	| ((
			current: Readonly<Record<string, unknown>>,
	  ) => readonly SettingsAtomicPatch[] | Promise<readonly SettingsAtomicPatch[]>);

function assertOwnershipExtraPatchPaths(patches: readonly SettingsAtomicPatch[]): void {
	if (patches.some(patch => OWNERSHIP_PROJECTION_PATHS.has(patch.path))) {
		throw new Error("Durable ownership extra patches cannot target modelProfile.ownership or modelProfile.default.");
	}
}

export async function commitDurableModelProfileOwnershipWithResult(
	settings: DurableModelProfileOwnershipStore,
	marker: ModelProfileOwnershipMarker,
	extraPatches: DurableModelProfileOwnershipExtraPatches = [],
	validateCurrent?: (current?: Readonly<Record<string, unknown>>) => Promise<void> | void,
	observedOwnership?: DurableModelProfileOwnership,
	postCommitPatches?: (
		current: Readonly<Record<string, unknown>>,
		ownership: DurableModelProfileOwnership,
	) => readonly SettingsAtomicPatch[],
): Promise<DurableModelProfileOwnershipCommit> {
	const requestedMarker = validateModelProfileOwnershipMarker(marker);
	if (!requestedMarker) throw new InvalidModelProfileOwnershipError();
	if (typeof extraPatches !== "function") assertOwnershipExtraPatchPaths(extraPatches);
	const expected = observedOwnership ?? readDurableModelProfileOwnership(settings);
	let result = expected;
	let wrote = false;
	await settings.commitAtomicBatchWithCurrent(async current => {
		const actual = readDurableModelProfileOwnershipFromRaw(current);
		if (actual.version !== expected.version || !markersEqual(actual.marker, expected.marker)) {
			throw new ModelProfileOwnershipConflictError(expected.version, actual.version, actual.marker);
		}
		await validateCurrent?.(current);
		const patches = typeof extraPatches === "function" ? await extraPatches(current) : extraPatches;
		assertOwnershipExtraPatchPaths(patches);
		if (
			actual.version > 0 &&
			markersEqual(actual.marker, requestedMarker) &&
			extraPatchesAlreadyApplied(current, patches)
		) {
			result = actual;
			return [];
		}
		result = nextDurableModelProfileOwnership(actual, requestedMarker);
		wrote = true;
		const postPatches = postCommitPatches?.(current, result) ?? [];
		assertOwnershipExtraPatchPaths(postPatches);
		return [
			{ path: "modelProfile.ownership", op: "set", value: result },
			requestedMarker.kind === "profile"
				? { path: "modelProfile.default", op: "set", value: requestedMarker.profile }
				: { path: "modelProfile.default", op: "unset" },
			...patches,
			...postPatches,
		];
	});
	return { ownership: result, wrote };
}

export async function commitDurableModelProfileOwnership(
	settings: DurableModelProfileOwnershipStore,
	marker: ModelProfileOwnershipMarker,
	extraPatches: DurableModelProfileOwnershipExtraPatches = [],
	validateCurrent?: (current?: Readonly<Record<string, unknown>>) => Promise<void> | void,
	observedOwnership?: DurableModelProfileOwnership,
): Promise<DurableModelProfileOwnership> {
	return (
		await commitDurableModelProfileOwnershipWithResult(
			settings,
			marker,
			extraPatches,
			validateCurrent,
			observedOwnership,
		)
	).ownership;
}
