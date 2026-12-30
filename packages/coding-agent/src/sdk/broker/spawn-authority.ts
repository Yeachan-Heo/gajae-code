import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	cloneSpawnRelation,
	isPersistedAbsolutePath,
	isSpawnRelationV1,
	SPAWN_RELATION_VERSION,
	type SpawnRelationV1,
	spawnRelationId,
} from "../subsession-relation";
import { canonicalJson } from "./canonical-json";
import type { SpawnSubstrateAvailability } from "./spawn-substrate";

/** Nested hosted enrollment is disabled; the enrolled top-level parent is the root. */
export const HOSTED_CHILDREN_PER_ROOT = 4;
export const HOSTED_CHILDREN_MAX_DEPTH = 2;

export type SpawnClaimV2 = {
	version: 2;
	claimId: string;
	lifecycleIdentity: string;
	/** Opaque binding of the raw selector request, retained for catalog-independent replay. */
	requestBindingMac?: string;
	/** Budget owner: the enrolled top-level parent whose capacity and depth cover this child. */
	parentRootSessionId?: string;
	/** Immediate hosted parent that owns this claim; distinct from the budget root for nested children. */
	parentSessionId?: string;
	bindingMac: string;
	/** Durable worktree intent and pre-effect ownership, persisted before preparation. */
	worktree?: SpawnWorktreeIntentV1;
	state:
		| "prepared"
		| "substrate_starting"
		| "authority_active"
		| "seed_prepared"
		| "dispatching"
		| "accepted"
		| "pre_send_rejected"
		| "uncertain"
		| "closed";
	failure?: SpawnSubstrateFailure;
	preSendLease?: { epoch: string; status: "owned" | "consumed" };
	childId?: string;
	/** Launch cwd committed before substrate launch so exact recovery can locate an unproved launch. */
	launchCwd?: string;
	/** Launch proof retained while registration is still unbound so a later retry can re-prove or close it. */
	substrateProof?: SpawnSubstrateProof;
	seed?: SeedDeliveryV2;
	authorityRef?: string;
	createdAt: number;
	updatedAt: number;
};

export type SpawnWorktreeIntentV1 = {
	version: 1;
	repoRoot: string;
	worktreePath: string;
	detached: boolean;
	baseRef: string;
	branchName?: string;
	/** Whether a matching worktree was already registered before preparation. */
	existedBefore: boolean;
	/** Whether the target branch already existed before preparation. */
	branchExistedBefore: boolean;
	/** Claim-specific proof persisted before preparation and written into a created worktree. */
	ownershipProof?: string;
};

export type SpawnSubstrateFailure = {
	substrateKind: "tmux" | "psmux" | "headless";
	code: string;
	message: string;
};

export type SeedDeliveryV2 = {
	version: 2;
	phase: "prepared" | "dispatching" | "accepted" | "pre_send_rejected" | "uncertain";
	clientRef: string;
	commandId?: string;
	turnId?: string;
	acceptedAt?: number;
	lastQ26Status?: "accepted" | "in_flight" | "terminal_ok" | "failed" | "unknown";
	observedAt?: number;
};

/** Live-only capability check. Implementations must not retain either argument. */
export interface MasterCapabilityVerifier {
	verifyMasterCapability(
		ownerSessionId: string,
		rawCapability: string,
		attestationEpoch: string,
	): Promise<{ allowed: boolean }>;
}

/** Structured, shell-free child launch contract owned by the Broker. */
export interface SpawnSubstrateLaunchSpec {
	childSessionId: string;
	cwd: string;
	argv: readonly string[];
	/** Broker-inherited values are filtered to the portable launch subset. */
	inheritedEnv?: Readonly<Record<string, string>>;
	/** Child-specific values are part of this spec and must be shell-safe. */
	env?: Readonly<Record<string, string>>;
}

/** Durable facts required to re-prove one spawned substrate without task material. */
export type SpawnSubstrateProof = {
	substrateKind: "tmux" | "psmux" | "headless";
	providerIdentity: string;
	nativeSessionId?: string;
	pid?: number;
	processIncarnation?: string;
	ownerGeneration?: number;
	stateFileProof?: Readonly<Record<string, string | number>>;
};

export type SpawnLifecycleOwner = { pid: number; incarnation: string };

export type SpawnLifecycleOwnerResolution =
	| { ok: true; owner: SpawnLifecycleOwner }
	| { ok: false; code: "owner_deadline" | "owner_unsupported" | "owner_proof_failed" | "owner_ambiguous" };

export interface SpawnSubstrateProvider {
	/** Whether this host can reach a viable managed substrate for spawned children. */
	availability?(): SpawnSubstrateAvailability;
	launch(spec: SpawnSubstrateLaunchSpec): Promise<
		| { ok: true; proof: SpawnSubstrateProof }
		| {
				ok: false;
				code: "substrate_unavailable" | "substrate_proof_failed";
				message: string;
				/** True when launch may have left a substrate that exact cleanup did not prove gone. */
				cleanupUnproven?: boolean;
		  }
	>;
	verify(proof: SpawnSubstrateProof): Promise<"verified" | "mismatch" | "gone">;
	/** Live-only host mapping; the substrate proof remains cleanup authority. */
	resolveLifecycleOwner(proof: SpawnSubstrateProof, deadlineAt: number): Promise<SpawnLifecycleOwnerResolution>;
	close(proof: SpawnSubstrateProof): Promise<{ ok: boolean; code?: string }>;
	/**
	 * Exact crash recovery for a claim interrupted before launch proof was persisted.
	 * Returns `absent` only when no launch effect for this locator can exist;
	 * `found` with the exact substrate proof when one exists; otherwise `uncertain`.
	 */
	recoverLaunch?(locator: SpawnLaunchLocator): Promise<SpawnLaunchRecovery>;
}

export type SpawnAuthorityCloseState = "active" | "close_requested" | "closed" | "uncertain";

/**
 * Exact, durable ownership evidence for a child substrate. It is deliberately
 * structural: request text, capability material, and their derivatives never
 * belong in this record.
 */
export type SpawnAuthorityV1 = {
	version: 1;
	authorityId: string;
	claimId: string;
	childId: string;
	ownerSessionId: string;
	/** Absent for existing master authorities. Parent ownership pins one host incarnation. */
	ownerKind?: "parent";
	ownerEndpointGeneration?: number;
	ownerPid?: number;
	ownerIncarnation?: string;
	ownerCwd?: string;
	ownerStateRoot?: string;
	lifecycleIdentity: string;
	substrateKind: SpawnSubstrateProof["substrateKind"];
	providerIdentity: string;
	nativeSessionId?: string;
	pid?: number;
	processIncarnation?: string;
	ownerGeneration?: number;
	stateFileProof?: Readonly<Record<string, string | number>>;
	/**
	 * Identity of the child HOST endpoint proven at registration. Distinct from
	 * the substrate `pid`/`processIncarnation` above: proving the multiplexer
	 * substrate is intact says nothing about which host answers on that session
	 * id. Optional so pre-pin v1 rows still reopen; recovery treats an absent
	 * pin as missing authority and fails closed rather than matching by id.
	 */
	endpointGeneration?: number;
	endpointPid?: number;
	endpointIncarnation?: string;
	/** Launch locator, so a colliding generation/pid in another workspace cannot pass. */
	endpointCwd?: string;
	endpointStateRoot?: string;
	/**
	 * Canonical (symlink-resolved) path of `endpointStateRoot`, taken when the
	 * child host registered. Ownership attribution compares only this value: the
	 * stored spelling is never re-resolved later, since a retargeted symlink would
	 * then name another directory. Absent on rows written before it existed, and
	 * when the root could not be resolved; such a row attributes the child to no
	 * listed row.
	 */
	endpointStateRootIdentity?: string;
	closeState: SpawnAuthorityCloseState;
	/** Durable parent→child relation, committed before seed delivery. */
	relation?: SpawnRelationV1;
	orphanedAt?: number;
	orphanRecoveredAt?: number;
	closeRequestedAt?: number;
	closedAt?: number;
	createdAt: number;
	updatedAt: number;
};

/** The spawning master of one child session id and the canonical state roots its host registered in. */
export type SpawnOwnerRecord = { ownerSessionId: string; stateRoots: ReadonlySet<string> };

/** One child's spawn relation with the canonical state roots that child host registered in. */
export type SpawnRelationRecord = { relation: SpawnRelationV1; stateRoots: ReadonlySet<string> };

export type SpawnLaunchLocator = {
	childSessionId: string;
	cwd: string;
};

export type SpawnLaunchRecovery =
	| { kind: "absent" }
	| { kind: "found"; proof: SpawnSubstrateProof }
	| { kind: "uncertain" };

export type SpawnClaimTransition = {
	claimId: string;
	from: SpawnClaimV2["state"];
	to: SpawnClaimV2["state"];
	/** Required when the transition consumes the one pre-send lease. */
	leaseEpoch?: string;
	/** The fresh child ID is committed before substrate launch. */
	childId?: string;
	/** The exact launch cwd is committed with the pre-launch transition. */
	launchCwd?: string;
	/** Launch proof may be appended to the pre-registration state for later reconciliation. */
	substrateProof?: SpawnSubstrateProof;
	/** Required for seed and terminal state transitions that carry Q26 facts. */
	seed?: SeedDeliveryV2;
	failure?: SpawnSubstrateFailure;
	/** Required when exact substrate authority becomes active or closes. */
	authority?: SpawnAuthorityV1;
	/** Required to downgrade dispatching only when no frame was handed off. */
	provenNoHandoff?: true;
};

export type SpawnAuthorityTransitionResult = {
	claim: SpawnClaimV2;
	authority?: SpawnAuthorityV1;
};

export class SpawnAuthorityTransitionError extends Error {
	constructor(readonly code: "claim_not_found" | "stale_transition" | "illegal_transition" | "invalid_transition") {
		super("Spawn authority transition was rejected.");
		this.name = "SpawnAuthorityTransitionError";
	}
}

export type SpawnClaimDecision =
	| { kind: "owner"; claim: SpawnClaimV2; recovery: boolean }
	| { kind: "in_progress"; claim: SpawnClaimV2 }
	| { kind: "replay"; claim: SpawnClaimV2 }
	| { kind: "terminal"; claim: SpawnClaimV2 }
	| { kind: "terminal_uncertain"; claim: SpawnClaimV2 }
	| { kind: "idempotency_conflict"; claim: SpawnClaimV2 }
	| { kind: "capacity"; cap: number }
	| { kind: "depth"; maxDepth: number }
	| { kind: "worktree_in_use"; claim: SpawnClaimV2 }
	| { kind: "managed_key_conflict" };

type StoredClaim = {
	version: 1;
	claim: SpawnClaimV2;
	authority?: SpawnAuthorityV1;
	integrity: string;
};

type ManagedKeyReservation = {
	version: 1;
	kind: "managed_key_reservation";
	aliasIdentities: string[];
	managedIdentity: string;
	controlRoot: string;
	integrity: string;
};

type SpawnAuthorityDurableWrite = {
	claim: SpawnClaimV2;
	authority?: SpawnAuthorityV1;
};

export interface SpawnAuthorityStoreOptions {
	/** Test-only hook that runs before the journal record becomes durable. */
	beforeSyncForTest?: (write: SpawnAuthorityDurableWrite) => Promise<void> | void;
	/** Test-only hook after both file and parent-directory fsync complete. */
	afterSyncForTest?: (write: SpawnAuthorityDurableWrite) => Promise<void> | void;
	/** Test-only hook between the file barrier and the parent-directory barrier. */
	beforeDirectorySyncForTest?: (write: SpawnAuthorityDurableWrite) => Promise<void> | void;
}

function claimReservesWorktree(claim: SpawnClaimV2, authority: SpawnAuthorityV1 | undefined): boolean {
	if (!claim.worktree) return false;
	if (claim.state === "closed") return false;
	// Hold the canonical target reservation for the claim's whole lifetime. Worktree
	// preparation finishes before the host is indexed, and index visibility can lag
	// or fail independently of the durable authority, so only a proven closed
	// authority or an explicitly rejected pre-launch claim releases the target.
	if (authority !== undefined) return authority.closeState !== "closed";
	return claim.state !== "pre_send_rejected";
}

const CLAIM_STATES = new Set<SpawnClaimV2["state"]>([
	"prepared",
	"substrate_starting",
	"authority_active",
	"seed_prepared",
	"dispatching",
	"accepted",
	"pre_send_rejected",
	"uncertain",
	"closed",
]);
const SEED_PHASES = new Set<SeedDeliveryV2["phase"]>([
	"prepared",
	"dispatching",
	"accepted",
	"pre_send_rejected",
	"uncertain",
]);
const Q26_STATUSES = new Set<NonNullable<SeedDeliveryV2["lastQ26Status"]>>([
	"accepted",
	"in_flight",
	"terminal_ok",
	"failed",
	"unknown",
]);
const CLOSE_STATES = new Set<SpawnAuthorityCloseState>(["active", "close_requested", "closed", "uncertain"]);
const CLAIM_KEYS = new Set([
	"version",
	"claimId",
	"lifecycleIdentity",
	"requestBindingMac",
	"parentRootSessionId",
	"parentSessionId",
	"bindingMac",
	"worktree",
	"state",
	"failure",
	"preSendLease",
	"childId",
	"launchCwd",
	"substrateProof",
	"seed",
	"authorityRef",
	"createdAt",
	"updatedAt",
]);
const SEED_KEYS = new Set([
	"version",
	"phase",
	"clientRef",
	"commandId",
	"turnId",
	"acceptedAt",
	"lastQ26Status",
	"observedAt",
]);
const AUTHORITY_KEYS = new Set([
	"version",
	"authorityId",
	"claimId",
	"childId",
	"ownerSessionId",
	"ownerKind",
	"ownerEndpointGeneration",
	"ownerPid",
	"ownerIncarnation",
	"ownerCwd",
	"ownerStateRoot",
	"lifecycleIdentity",
	"substrateKind",
	"providerIdentity",
	"nativeSessionId",
	"pid",
	"processIncarnation",
	"ownerGeneration",
	"stateFileProof",
	"endpointGeneration",
	"endpointPid",
	"endpointIncarnation",
	"endpointCwd",
	"endpointStateRoot",
	"endpointStateRootIdentity",
	"closeState",
	"relation",
	"orphanedAt",
	"orphanRecoveredAt",
	"closeRequestedAt",
	"closedAt",
	"createdAt",
	"updatedAt",
]);
const SUBSTRATE_KINDS = new Set<SpawnSubstrateProof["substrateKind"]>(["tmux", "psmux", "headless"]);
const FORBIDDEN_FIELD =
	/(?:task|prompt|capability|idempotency|fingerprint|requesthash|digest|credential|token|secret|password|stderr)/i;
const TRANSITION_EDGES: Readonly<Record<SpawnClaimV2["state"], readonly SpawnClaimV2["state"][]>> = {
	prepared: ["substrate_starting", "pre_send_rejected", "uncertain", "closed"],
	substrate_starting: ["substrate_starting", "authority_active", "pre_send_rejected", "uncertain", "closed"],
	authority_active: ["seed_prepared", "pre_send_rejected", "uncertain", "closed"],
	seed_prepared: ["dispatching", "pre_send_rejected", "uncertain", "closed"],
	dispatching: ["accepted", "pre_send_rejected", "uncertain", "closed"],
	accepted: ["uncertain", "closed"],
	pre_send_rejected: ["uncertain", "closed"],
	uncertain: ["pre_send_rejected", "closed"],
	closed: [],
};

function hasOnlyKeys(value: Record<string, unknown>, keys: Set<string>): boolean {
	return Object.keys(value).every(key => keys.has(key) && !FORBIDDEN_FIELD.test(key));
}

function isOpaque(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 512;
}

function isLaunchCwd(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 4096 &&
		!value.includes("\0") &&
		path.isAbsolute(value)
	);
}

export function isTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStateFileProof(value: unknown): value is Readonly<Record<string, string | number>> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proof = value as Record<string, unknown>;
	return (
		Object.keys(proof).length <= 64 &&
		Object.entries(proof).every(
			([key, field]) =>
				/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(key) &&
				!FORBIDDEN_FIELD.test(key) &&
				((typeof field === "string" && isOpaque(field)) || isNonNegativeInteger(field)),
		)
	);
}

export function isSpawnSubstrateProof(value: unknown): value is SpawnSubstrateProof {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proof = value as Record<string, unknown>;
	return (
		Object.keys(proof).every(
			key =>
				key === "substrateKind" ||
				key === "providerIdentity" ||
				key === "nativeSessionId" ||
				key === "pid" ||
				key === "processIncarnation" ||
				key === "ownerGeneration" ||
				key === "stateFileProof",
		) &&
		typeof proof.substrateKind === "string" &&
		SUBSTRATE_KINDS.has(proof.substrateKind as SpawnSubstrateProof["substrateKind"]) &&
		isOpaque(proof.providerIdentity) &&
		(proof.nativeSessionId === undefined || isOpaque(proof.nativeSessionId)) &&
		(proof.pid === undefined || isPositiveInteger(proof.pid)) &&
		(proof.processIncarnation === undefined || isOpaque(proof.processIncarnation)) &&
		(proof.ownerGeneration === undefined || isNonNegativeInteger(proof.ownerGeneration)) &&
		(proof.stateFileProof === undefined || isStateFileProof(proof.stateFileProof)) &&
		(proof.nativeSessionId !== undefined || (proof.pid !== undefined && proof.processIncarnation !== undefined))
	);
}

function isSeed(value: unknown): value is SeedDeliveryV2 {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const seed = value as Record<string, unknown>;
	if (
		!hasOnlyKeys(seed, SEED_KEYS) ||
		seed.version !== 2 ||
		typeof seed.phase !== "string" ||
		!SEED_PHASES.has(seed.phase as SeedDeliveryV2["phase"]) ||
		!isOpaque(seed.clientRef) ||
		(seed.commandId !== undefined && !isOpaque(seed.commandId)) ||
		(seed.turnId !== undefined && !isOpaque(seed.turnId)) ||
		(seed.acceptedAt !== undefined && !isTimestamp(seed.acceptedAt)) ||
		(seed.lastQ26Status !== undefined &&
			(typeof seed.lastQ26Status !== "string" ||
				!Q26_STATUSES.has(seed.lastQ26Status as NonNullable<SeedDeliveryV2["lastQ26Status"]>))) ||
		(seed.observedAt !== undefined && !isTimestamp(seed.observedAt))
	)
		return false;
	if (seed.phase === "accepted")
		return isOpaque(seed.commandId) && isOpaque(seed.turnId) && isTimestamp(seed.acceptedAt);
	if (seed.phase === "prepared" || seed.phase === "dispatching" || seed.phase === "pre_send_rejected")
		return seed.commandId === undefined && seed.turnId === undefined && seed.acceptedAt === undefined;
	return true;
}

export function isSpawnAuthorityV1(value: unknown): value is SpawnAuthorityV1 {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const authority = value as Record<string, unknown>;
	return (
		hasOnlyKeys(authority, AUTHORITY_KEYS) &&
		authority.version === 1 &&
		isOpaque(authority.authorityId) &&
		isOpaque(authority.claimId) &&
		isOpaque(authority.childId) &&
		isOpaque(authority.ownerSessionId) &&
		(authority.ownerKind === "parent"
			? isPositiveInteger(authority.ownerEndpointGeneration) &&
				isPositiveInteger(authority.ownerPid) &&
				isOpaque(authority.ownerIncarnation) &&
				isOpaque(authority.ownerCwd) &&
				isOpaque(authority.ownerStateRoot)
			: authority.ownerKind === undefined &&
				authority.ownerEndpointGeneration === undefined &&
				authority.ownerPid === undefined &&
				authority.ownerIncarnation === undefined &&
				authority.ownerCwd === undefined &&
				authority.ownerStateRoot === undefined) &&
		isOpaque(authority.lifecycleIdentity) &&
		typeof authority.substrateKind === "string" &&
		SUBSTRATE_KINDS.has(authority.substrateKind as SpawnSubstrateProof["substrateKind"]) &&
		isOpaque(authority.providerIdentity) &&
		(authority.endpointGeneration === undefined || isNonNegativeInteger(authority.endpointGeneration)) &&
		(authority.endpointPid === undefined || isPositiveInteger(authority.endpointPid)) &&
		(authority.endpointIncarnation === undefined || isOpaque(authority.endpointIncarnation)) &&
		(authority.endpointCwd === undefined || isOpaque(authority.endpointCwd)) &&
		(authority.endpointStateRoot === undefined || isOpaque(authority.endpointStateRoot)) &&
		(authority.endpointStateRootIdentity === undefined || isOpaque(authority.endpointStateRootIdentity)) &&
		(authority.nativeSessionId === undefined || isOpaque(authority.nativeSessionId)) &&
		(authority.pid === undefined || isPositiveInteger(authority.pid)) &&
		(authority.processIncarnation === undefined || isOpaque(authority.processIncarnation)) &&
		(authority.ownerGeneration === undefined || isNonNegativeInteger(authority.ownerGeneration)) &&
		(authority.stateFileProof === undefined || isStateFileProof(authority.stateFileProof)) &&
		(authority.nativeSessionId !== undefined ||
			(authority.pid !== undefined && authority.processIncarnation !== undefined)) &&
		typeof authority.closeState === "string" &&
		CLOSE_STATES.has(authority.closeState as SpawnAuthorityCloseState) &&
		(authority.relation === undefined ||
			(isSpawnRelationV1(authority.relation) &&
				authority.ownerKind === "parent" &&
				authority.relation.parentSessionId === authority.ownerSessionId &&
				authority.relation.childSessionId === authority.childId)) &&
		(authority.orphanedAt === undefined || isTimestamp(authority.orphanedAt)) &&
		(authority.orphanRecoveredAt === undefined || isTimestamp(authority.orphanRecoveredAt)) &&
		(authority.closeRequestedAt === undefined || isTimestamp(authority.closeRequestedAt)) &&
		(authority.closedAt === undefined || isTimestamp(authority.closedAt)) &&
		isTimestamp(authority.createdAt) &&
		isTimestamp(authority.updatedAt) &&
		authority.updatedAt >= authority.createdAt &&
		(authority.closeState !== "closed" || isTimestamp(authority.closedAt)) &&
		(authority.closeState !== "close_requested" || isTimestamp(authority.closeRequestedAt))
	);
}

function hasClaimStateShape(claim: SpawnClaimV2): boolean {
	switch (claim.state) {
		case "prepared":
			return (
				claim.childId === undefined &&
				claim.substrateProof === undefined &&
				claim.seed === undefined &&
				claim.authorityRef === undefined
			);
		case "substrate_starting":
			return claim.childId !== undefined && claim.seed === undefined && claim.authorityRef === undefined;
		case "authority_active":
			return claim.childId !== undefined && claim.seed === undefined && claim.authorityRef !== undefined;
		case "seed_prepared":
			return claim.childId !== undefined && claim.authorityRef !== undefined && claim.seed?.phase === "prepared";
		case "dispatching":
			return claim.childId !== undefined && claim.authorityRef !== undefined && claim.seed?.phase === "dispatching";
		case "accepted":
			return claim.childId !== undefined && claim.authorityRef !== undefined && claim.seed?.phase === "accepted";
		case "pre_send_rejected":
			return claim.seed === undefined || claim.seed.phase === "pre_send_rejected";
		case "uncertain":
			return claim.seed === undefined || claim.seed.phase === "uncertain";
		case "closed":
			return true;
	}
}

function isSpawnSubstrateFailure(value: unknown): value is SpawnSubstrateFailure {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const failure = value as Record<string, unknown>;
	return (
		Object.keys(failure).every(key => key === "substrateKind" || key === "code" || key === "message") &&
		SUBSTRATE_KINDS.has(failure.substrateKind as SpawnSubstrateProof["substrateKind"]) &&
		isOpaque(failure.code) &&
		isOpaque(failure.message) &&
		failure.message.length <= 2048
	);
}

export function isSpawnClaimV2(value: unknown): value is SpawnClaimV2 {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const claim = value as Record<string, unknown>;
	const lease = claim.preSendLease;
	const typed =
		hasOnlyKeys(claim, CLAIM_KEYS) &&
		claim.version === 2 &&
		isOpaque(claim.claimId) &&
		isOpaque(claim.lifecycleIdentity) &&
		(claim.parentRootSessionId === undefined || isOpaque(claim.parentRootSessionId)) &&
		(claim.parentSessionId === undefined || isOpaque(claim.parentSessionId)) &&
		(claim.requestBindingMac === undefined ||
			(typeof claim.requestBindingMac === "string" && /^[0-9a-f]{64}$/i.test(claim.requestBindingMac))) &&
		/^[0-9a-f]{64}$/i.test(String(claim.bindingMac)) &&
		typeof claim.state === "string" &&
		CLAIM_STATES.has(claim.state as SpawnClaimV2["state"]) &&
		(lease === undefined ||
			(typeof lease === "object" &&
				lease !== null &&
				!Array.isArray(lease) &&
				Object.keys(lease).every(key => key === "epoch" || key === "status") &&
				isOpaque((lease as { epoch?: unknown }).epoch) &&
				((lease as { status?: unknown }).status === "owned" ||
					(lease as { status?: unknown }).status === "consumed"))) &&
		(claim.childId === undefined || isOpaque(claim.childId)) &&
		(claim.worktree === undefined || isSpawnWorktreeIntentV1(claim.worktree)) &&
		(claim.launchCwd === undefined || isLaunchCwd(claim.launchCwd)) &&
		(claim.substrateProof === undefined || isSpawnSubstrateProof(claim.substrateProof)) &&
		(claim.seed === undefined || isSeed(claim.seed)) &&
		(claim.authorityRef === undefined || isOpaque(claim.authorityRef)) &&
		(claim.failure === undefined || isSpawnSubstrateFailure(claim.failure)) &&
		isTimestamp(claim.createdAt) &&
		isTimestamp(claim.updatedAt) &&
		claim.updatedAt >= claim.createdAt;
	return typed && hasClaimStateShape(claim as SpawnClaimV2);
}

function isRecoverablePreSend(claim: SpawnClaimV2): boolean {
	return claim.state === "prepared" || (claim.state === "seed_prepared" && claim.seed?.phase === "prepared");
}

function claimTimestampAfter(current: number): number {
	if (current >= Number.MAX_SAFE_INTEGER) throw new Error("Spawn authority timestamp cannot advance.");
	return Math.max(Date.now(), current + 1);
}

function matchingAuthority(claim: SpawnClaimV2, authority: SpawnAuthorityV1 | undefined): boolean {
	return (
		authority !== undefined &&
		claim.authorityRef === authority.authorityId &&
		claim.claimId === authority.claimId &&
		claim.lifecycleIdentity === authority.lifecycleIdentity &&
		claim.childId === authority.childId
	);
}

function authorityBinding(authority: SpawnAuthorityV1): string {
	const {
		closeState: _closeState,
		orphanedAt: _orphanedAt,
		orphanRecoveredAt: _orphanRecoveredAt,
		closeRequestedAt: _closeRequestedAt,
		closedAt: _closedAt,
		createdAt: _createdAt,
		updatedAt: _updatedAt,
		...binding
	} = authority;
	return canonicalJson(binding);
}

function sameAuthorityBinding(left: SpawnAuthorityV1, right: SpawnAuthorityV1): boolean {
	return authorityBinding(left) === authorityBinding(right);
}

function hasParentOwnershipEvidence(authority: SpawnAuthorityV1, claim: SpawnClaimV2 | undefined): boolean {
	return (
		authority.ownerKind === "parent" ||
		(claim?.parentRootSessionId !== undefined && claim.parentRootSessionId === authority.ownerSessionId)
	);
}

function legacyRelationForAuthority(
	authority: SpawnAuthorityV1,
	claim: SpawnClaimV2 | undefined,
	fallbackCwd?: string,
): SpawnRelationV1 | undefined {
	if (authority.relation) return authority.relation;
	// Ordinary session.spawn authorities can carry the same owner/cwd fields; only
	// persisted parent ownership evidence may project them as hosted children.
	if (!hasParentOwnershipEvidence(authority, claim)) return undefined;
	const cwd = authority.endpointCwd ?? authority.ownerCwd ?? fallbackCwd;
	if (!cwd || !isPersistedAbsolutePath(cwd)) return undefined;
	return {
		version: SPAWN_RELATION_VERSION,
		relationId: spawnRelationId(authority.lifecycleIdentity),
		parentSessionId: authority.ownerSessionId,
		rootSessionId: claim?.parentRootSessionId ?? authority.ownerSessionId,
		childSessionId: authority.childId,
		createdAt: authority.createdAt,
		workspace: { cwd, worktreeRoot: null },
	};
}

function sameSeedIdentity(left: SeedDeliveryV2, right: SeedDeliveryV2): boolean {
	return left.version === right.version && left.clientRef === right.clientRef;
}

function cloneAuthority(authority: SpawnAuthorityV1 | undefined): SpawnAuthorityV1 | undefined {
	return authority === undefined
		? undefined
		: {
				...authority,
				...(authority.stateFileProof === undefined ? {} : { stateFileProof: { ...authority.stateFileProof } }),
				...(authority.relation === undefined ? {} : { relation: cloneSpawnRelation(authority.relation) }),
			};
}

function cloneClaim(claim: SpawnClaimV2): SpawnClaimV2 {
	return {
		...claim,
		...(claim.worktree === undefined ? {} : { worktree: { ...claim.worktree } }),
		...(claim.preSendLease === undefined ? {} : { preSendLease: { ...claim.preSendLease } }),
		...(claim.seed === undefined ? {} : { seed: { ...claim.seed } }),
	};
}

function isAbsolutePathValue(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 4096 && isPersistedAbsolutePath(value);
}

function isSpawnWorktreeIntentV1(value: unknown): value is SpawnWorktreeIntentV1 {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const intent = value as Record<string, unknown>;
	return (
		hasOnlyKeys(
			intent,
			new Set([
				"version",
				"repoRoot",
				"worktreePath",
				"detached",
				"baseRef",
				"branchName",
				"existedBefore",
				"branchExistedBefore",
				"ownershipProof",
			]),
		) &&
		intent.version === 1 &&
		isAbsolutePathValue(intent.repoRoot) &&
		isAbsolutePathValue(intent.worktreePath) &&
		typeof intent.detached === "boolean" &&
		isOpaque(intent.baseRef) &&
		(intent.branchName === undefined ||
			(typeof intent.branchName === "string" && intent.branchName.length > 0 && intent.branchName.length <= 256)) &&
		typeof intent.existedBefore === "boolean" &&
		typeof intent.branchExistedBefore === "boolean" &&
		(intent.ownershipProof === undefined ||
			(typeof intent.ownershipProof === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(intent.ownershipProof)))
	);
}

/** Caller-owned, in-memory replay state shared by the store and read-only inspection. */
export interface SpawnAuthorityJournalState {
	latest: Map<string, SpawnClaimV2>;
	authorities: Map<string, SpawnAuthorityV1>;
	managedKeyAliases: Map<string, Map<string, string>>;
	managedIdentityBindings: Map<string, { aliasIdentities: string[]; controlRoot: string }>;
}

export function createSpawnAuthorityJournalState(): SpawnAuthorityJournalState {
	return {
		latest: new Map(),
		authorities: new Map(),
		managedKeyAliases: new Map(),
		managedIdentityBindings: new Map(),
	};
}

function claimIntegrity(key: Uint8Array, claim: SpawnClaimV2, authority?: SpawnAuthorityV1): string {
	return createHmac("sha256", key)
		.update(canonicalJson({ claim, ...(authority === undefined ? {} : { authority }) }))
		.digest("hex");
}

function managedKeyReservationIntegrity(key: Uint8Array, reservation: ManagedKeyReservation): string {
	const { integrity: _integrity, ...facts } = reservation;
	return createHmac("sha256", key).update(canonicalJson(facts)).digest("hex");
}

function isManagedKeyReservation(value: unknown, key: Uint8Array): value is ManagedKeyReservation {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const row = value as Partial<ManagedKeyReservation>;
	return (
		Object.keys(row).every(
			field =>
				field === "version" ||
				field === "kind" ||
				field === "aliasIdentities" ||
				field === "managedIdentity" ||
				field === "controlRoot" ||
				field === "integrity",
		) &&
		row.version === 1 &&
		row.kind === "managed_key_reservation" &&
		Array.isArray(row.aliasIdentities) &&
		row.aliasIdentities.length > 0 &&
		row.aliasIdentities.every(identity => typeof identity === "string" && /^[0-9a-f]{64}$/i.test(identity)) &&
		new Set(row.aliasIdentities).size === row.aliasIdentities.length &&
		canonicalJson(row.aliasIdentities) === canonicalJson([...row.aliasIdentities].sort()) &&
		typeof row.managedIdentity === "string" &&
		/^[0-9a-f]{64}$/i.test(row.managedIdentity) &&
		typeof row.controlRoot === "string" &&
		path.isAbsolute(row.controlRoot) &&
		path.normalize(row.controlRoot) === row.controlRoot &&
		typeof row.integrity === "string" &&
		/^[0-9a-f]{64}$/i.test(row.integrity) &&
		timingSafeEqual(
			Buffer.from(row.integrity, "hex"),
			Buffer.from(managedKeyReservationIntegrity(key, row as ManagedKeyReservation), "hex"),
		)
	);
}

function rememberManagedKeyReservation(state: SpawnAuthorityJournalState, reservation: ManagedKeyReservation): boolean {
	const prior = state.managedIdentityBindings.get(reservation.managedIdentity);
	if (
		prior &&
		(prior.controlRoot !== reservation.controlRoot ||
			canonicalJson(prior.aliasIdentities) !== canonicalJson(reservation.aliasIdentities))
	)
		return false;
	if (prior) return false;
	state.managedIdentityBindings.set(reservation.managedIdentity, {
		aliasIdentities: [...reservation.aliasIdentities],
		controlRoot: reservation.controlRoot,
	});
	for (const alias of reservation.aliasIdentities) {
		const roots = state.managedKeyAliases.get(alias) ?? new Map<string, string>();
		const existingRoot = roots.get(reservation.managedIdentity);
		if (existingRoot !== undefined && existingRoot !== reservation.controlRoot) return false;
		roots.set(reservation.managedIdentity, reservation.controlRoot);
		state.managedKeyAliases.set(alias, roots);
	}
	return true;
}

function isStoredClaim(value: unknown, key: Uint8Array): value is StoredClaim {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const row = value as Partial<StoredClaim>;
	return (
		Object.keys(row).every(
			field => field === "version" || field === "claim" || field === "authority" || field === "integrity",
		) &&
		row.version === 1 &&
		isSpawnClaimV2(row.claim) &&
		(row.authority === undefined || isSpawnAuthorityV1(row.authority)) &&
		(row.authority === undefined || matchingAuthority(row.claim, row.authority)) &&
		typeof row.integrity === "string" &&
		/^[0-9a-f]{64}$/i.test(row.integrity) &&
		timingSafeEqual(
			Buffer.from(row.integrity, "hex"),
			Buffer.from(claimIntegrity(key, row.claim, row.authority), "hex"),
		)
	);
}

/** Replay one authenticated journal row into caller-owned memory, without filesystem effects. */
export function replaySpawnAuthorityJournalRow(state: SpawnAuthorityJournalState, row: unknown, key: Uint8Array): void {
	if (isManagedKeyReservation(row, key)) {
		if (!rememberManagedKeyReservation(state, row))
			throw new Error("Spawn authority journal managed key history is invalid.");
		return;
	}
	if (!isStoredClaim(row, key)) throw new Error("Spawn authority journal contains invalid durable evidence.");
	const prior = state.latest.get(row.claim.lifecycleIdentity);
	if (prior && (prior.claimId !== row.claim.claimId || row.claim.updatedAt <= prior.updatedAt))
		throw new Error("Spawn authority journal claim history is invalid.");
	state.latest.set(row.claim.lifecycleIdentity, row.claim);
	if (row.authority) state.authorities.set(row.claim.lifecycleIdentity, row.authority);
	else state.authorities.delete(row.claim.lifecycleIdentity);
}

export function validateSpawnAuthorityJournalAliases(state: SpawnAuthorityJournalState): void {
	for (const alias of state.managedKeyAliases.keys())
		if (state.latest.has(alias)) throw new Error("Spawn authority journal aliases an ordinary claim.");
}

const spawnAuthorityFileOperations = new Map<string, Promise<void>>();

async function withSpawnAuthorityFileLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
	const key = path.resolve(file);
	const prior = spawnAuthorityFileOperations.get(key) ?? Promise.resolve();
	const completion = Promise.withResolvers<void>();
	const gate = prior.then(() => completion.promise);
	spawnAuthorityFileOperations.set(key, gate);
	await prior;
	try {
		return await operation();
	} finally {
		completion.resolve();
		if (spawnAuthorityFileOperations.get(key) === gate) spawnAuthorityFileOperations.delete(key);
	}
}

/**
 * Append-only source of spawn-effect authority. It deliberately records no request
 * input: the opaque identity and raw/canonical structural binding MACs are its
 * only correlators.
 */
export class SpawnAuthorityStore {
	readonly #file: string;
	readonly #identityKey: Buffer;
	readonly #options: SpawnAuthorityStoreOptions;
	readonly #latest = new Map<string, SpawnClaimV2>();
	readonly #authorities = new Map<string, SpawnAuthorityV1>();
	readonly #managedKeyAliases = new Map<string, Map<string, string>>();
	readonly #managedIdentityBindings = new Map<string, { aliasIdentities: string[]; controlRoot: string }>();
	readonly #active = new Set<string>();
	#tail: Promise<void> = Promise.resolve();

	constructor(agentDir: string, brokerIdentityKey: string, options: SpawnAuthorityStoreOptions = {}) {
		if (!/^[0-9a-f]{64}$/i.test(brokerIdentityKey)) throw new Error("Broker identity key is invalid.");
		this.#file = path.join(agentDir, "sdk", "spawn-authority.jsonl");
		this.#identityKey = Buffer.from(brokerIdentityKey, "hex");
		this.#options = options;
	}

	get file(): string {
		return this.#file;
	}

	claims(): readonly SpawnClaimV2[] {
		return [...this.#latest.values()].map(cloneClaim);
	}

	claim(lifecycleIdentity: string): SpawnClaimV2 | undefined {
		const claim = this.#latest.get(lifecycleIdentity);
		return claim === undefined ? undefined : cloneClaim(claim);
	}

	authority(lifecycleIdentity: string): SpawnAuthorityV1 | undefined {
		return cloneAuthority(this.#authorities.get(lifecycleIdentity));
	}

	/** Durable parent projections, newest first, with unique relation identities. */
	relationsForParent(
		parentSessionId: string,
		fallbackCwd?: string,
	): readonly { relation: SpawnRelationV1; closeState: SpawnAuthorityCloseState }[] {
		const byId = new Map<string, { relation: SpawnRelationV1; closeState: SpawnAuthorityCloseState }>();
		for (const authority of this.#authorities.values()) {
			const relation =
				authority.relation ??
				legacyRelationForAuthority(authority, this.#latest.get(authority.lifecycleIdentity), fallbackCwd);
			if (!relation || relation.parentSessionId !== parentSessionId) continue;
			byId.set(relation.relationId, {
				relation: cloneSpawnRelation(relation),
				closeState: authority.closeState,
			});
		}
		return [...byId.values()].sort((left, right) => right.relation.createdAt - left.relation.createdAt);
	}

	/** Unique durable relation per child session id with the canonical roots that child registered in. */
	spawnRelationsByChild(): ReadonlyMap<string, SpawnRelationRecord> {
		const relations = new Map<string, { relation: SpawnRelationV1; stateRoots: Set<string> }>();
		const conflicted = new Set<string>();
		for (const authority of this.#authorities.values()) {
			const relation = legacyRelationForAuthority(
				authority,
				this.#latest.get(authority.lifecycleIdentity),
				undefined,
			);
			if (!relation) continue;
			const prior = relations.get(relation.childSessionId);
			if (prior !== undefined && prior.relation.relationId !== relation.relationId) {
				conflicted.add(relation.childSessionId);
				continue;
			}
			const entry = prior ?? { relation: cloneSpawnRelation(relation), stateRoots: new Set<string>() };
			if (authority.endpointStateRootIdentity !== undefined)
				entry.stateRoots.add(authority.endpointStateRootIdentity);
			relations.set(relation.childSessionId, entry);
		}
		for (const childId of conflicted) relations.delete(childId);
		const records = new Map<string, SpawnRelationRecord>();
		for (const [childId, entry] of relations) records.set(childId, entry);
		return records;
	}

	/**
	 * Spawning master per child session id, with the canonical state roots the
	 * child's host registered in. A child that more than one recorded authority
	 * attributes to different owners is omitted: ownership is reported only when
	 * the durable evidence names exactly one master. An authority without a
	 * registration-time canonical root (pre-pin, or written before that field
	 * existed) contributes no root, so on its own it attributes the child to no row.
	 */
	spawnOwnersByChild(): ReadonlyMap<string, SpawnOwnerRecord> {
		const owners = new Map<string, { ownerSessionId: string; stateRoots: Set<string> }>();
		const conflicted = new Set<string>();
		for (const authority of this.#authorities.values()) {
			const prior = owners.get(authority.childId);
			if (prior !== undefined && prior.ownerSessionId !== authority.ownerSessionId) {
				conflicted.add(authority.childId);
				continue;
			}
			const entry = prior ?? { ownerSessionId: authority.ownerSessionId, stateRoots: new Set<string>() };
			if (authority.endpointStateRootIdentity !== undefined)
				entry.stateRoots.add(authority.endpointStateRootIdentity);
			owners.set(authority.childId, entry);
		}
		for (const childId of conflicted) owners.delete(childId);
		return owners;
	}

	async open(): Promise<void> {
		await this.#serial(async () => {
			await fs.mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
			this.#latest.clear();
			this.#authorities.clear();
			this.#managedKeyAliases.clear();
			this.#managedIdentityBindings.clear();
			let source = "";
			try {
				source = await Bun.file(this.#file).text();
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			const state = this.#journalState();
			for (const line of source.split("\n")) {
				if (!line) continue;
				let row: unknown;
				try {
					row = Bun.JSON5.parse(line);
				} catch {
					throw new Error("Spawn authority journal contains malformed durable evidence.");
				}
				replaySpawnAuthorityJournalRow(state, row, this.#identityKey);
			}
			validateSpawnAuthorityJournalAliases(state);
		});
	}

	#journalState(): SpawnAuthorityJournalState {
		return {
			latest: this.#latest,
			authorities: this.#authorities,
			managedKeyAliases: this.#managedKeyAliases,
			managedIdentityBindings: this.#managedIdentityBindings,
		};
	}

	/**
	 * Durably reserves an ordinary session.spawn idempotency identity for one
	 * managed native identity. Multiple managed roots may share the alias, but an
	 * ordinary claim and a managed reservation can never both win.
	 */
	async reserveManagedKeyAliases(
		aliasIdentities: readonly string[],
		managedIdentity: string,
		controlRoot: string,
	): Promise<boolean> {
		const aliases = [...new Set(aliasIdentities)].sort();
		if (
			aliases.length === 0 ||
			aliases.some(identity => !/^[0-9a-f]{64}$/i.test(identity)) ||
			!/^[0-9a-f]{64}$/i.test(managedIdentity) ||
			!path.isAbsolute(controlRoot) ||
			path.normalize(controlRoot) !== controlRoot
		)
			throw new Error("Invalid managed spawn key reservation.");
		return await this.#serial(async () => {
			if (aliases.some(alias => this.#latest.has(alias))) return false;
			const prior = this.#managedIdentityBindings.get(managedIdentity);
			if (prior)
				return prior.controlRoot === controlRoot && canonicalJson(prior.aliasIdentities) === canonicalJson(aliases);
			for (const alias of aliases) {
				const roots = this.#managedKeyAliases.get(alias);
				const existingRoot = roots?.get(managedIdentity);
				if (existingRoot !== undefined && existingRoot !== controlRoot) return false;
			}
			const reservation: ManagedKeyReservation = {
				version: 1,
				kind: "managed_key_reservation",
				aliasIdentities: aliases,
				managedIdentity,
				controlRoot,
				integrity: "",
			};
			reservation.integrity = managedKeyReservationIntegrity(this.#identityKey, reservation);
			await this.#appendRow(reservation);
			rememberManagedKeyReservation(this.#journalState(), reservation);
			return true;
		});
	}

	#worktreeReservationConflict(
		lifecycleIdentity: string,
		worktreeIntent: SpawnWorktreeIntentV1,
	): SpawnClaimV2 | undefined {
		const target = path.resolve(worktreeIntent.worktreePath);
		for (const candidate of this.#latest.values()) {
			if (candidate.lifecycleIdentity === lifecycleIdentity || !candidate.worktree) continue;
			if (path.resolve(candidate.worktree.worktreePath) !== target) continue;
			if (!claimReservesWorktree(candidate, this.#authorities.get(candidate.lifecycleIdentity))) continue;
			return candidate;
		}
		return undefined;
	}

	async claimOrJoin(
		lifecycleIdentity: string,
		bindingMac: string | undefined,
		requestBindingMac = bindingMac,
		parentRootSessionId?: string,
		worktreeIntent?: SpawnWorktreeIntentV1,
		parentDepth = 0,
		parentSessionId = parentRootSessionId,
	): Promise<SpawnClaimDecision> {
		if (
			!isOpaque(lifecycleIdentity) ||
			(parentRootSessionId !== undefined && !isOpaque(parentRootSessionId)) ||
			(parentSessionId !== undefined && !isOpaque(parentSessionId)) ||
			!Number.isInteger(parentDepth) ||
			parentDepth < 0 ||
			parentDepth > 64 ||
			(bindingMac !== undefined && !/^[0-9a-f]{64}$/i.test(bindingMac)) ||
			requestBindingMac === undefined ||
			!/^[0-9a-f]{64}$/i.test(requestBindingMac) ||
			(worktreeIntent !== undefined && !isSpawnWorktreeIntentV1(worktreeIntent))
		)
			throw new Error("Invalid opaque spawn claim key.");
		return await this.#serial(async () => {
			if (this.#managedKeyAliases.has(lifecycleIdentity)) return { kind: "managed_key_conflict" };
			const current = this.#latest.get(lifecycleIdentity);
			if (!current) {
				if (bindingMac === undefined) throw new Error("A canonical spawn binding is required for a new claim.");
				if (worktreeIntent) {
					const conflict = this.#worktreeReservationConflict(lifecycleIdentity, worktreeIntent);
					if (conflict) return { kind: "worktree_in_use", claim: cloneClaim(conflict) };
				}
				if (parentRootSessionId !== undefined) {
					if (parentDepth >= HOSTED_CHILDREN_MAX_DEPTH)
						return { kind: "depth", maxDepth: HOSTED_CHILDREN_MAX_DEPTH };
					let occupied = 0;
					for (const claim of this.#latest.values()) {
						const authority = this.#authorities.get(claim.lifecycleIdentity);
						const root =
							claim.parentRootSessionId ??
							(authority?.ownerKind === "parent" ? authority.ownerSessionId : undefined);
						if (root !== parentRootSessionId) continue;
						// Terminal seed results are NOT host release. Uncertain/closing hosts retain slots.
						if (
							authority
								? authority.closeState !== "closed"
								: claim.state !== "closed" && claim.state !== "pre_send_rejected"
						)
							occupied++;
					}
					if (occupied >= HOSTED_CHILDREN_PER_ROOT) return { kind: "capacity", cap: HOSTED_CHILDREN_PER_ROOT };
				}
				const now = Date.now();
				const claim: SpawnClaimV2 = {
					version: 2,
					claimId: randomBytes(24).toString("base64url"),
					lifecycleIdentity,
					requestBindingMac,
					...(parentRootSessionId === undefined ? {} : { parentRootSessionId }),
					...(parentSessionId === undefined ? {} : { parentSessionId }),
					...(worktreeIntent === undefined ? {} : { worktree: { ...worktreeIntent } }),
					bindingMac,
					state: "prepared",
					preSendLease: { epoch: randomBytes(24).toString("base64url"), status: "owned" },
					createdAt: now,
					updatedAt: now,
				};
				await this.#append(claim);
				this.#active.add(lifecycleIdentity);
				return { kind: "owner", claim: cloneClaim(claim), recovery: false };
			}
			const requestMatches =
				current.requestBindingMac === undefined
					? timingSafeEqual(Buffer.from(current.bindingMac, "hex"), Buffer.from(requestBindingMac, "hex"))
					: timingSafeEqual(Buffer.from(current.requestBindingMac, "hex"), Buffer.from(requestBindingMac, "hex"));
			if (
				!requestMatches ||
				current.parentRootSessionId !== parentRootSessionId ||
				(current.parentSessionId ?? current.parentRootSessionId) !== parentSessionId ||
				(bindingMac !== undefined &&
					!timingSafeEqual(Buffer.from(current.bindingMac, "hex"), Buffer.from(bindingMac, "hex")))
			)
				return { kind: "idempotency_conflict", claim: cloneClaim(current) };
			if (this.#active.has(lifecycleIdentity)) return { kind: "in_progress", claim: cloneClaim(current) };
			if (isRecoverablePreSend(current)) {
				if (current.worktree === undefined && worktreeIntent !== undefined) {
					const conflict = this.#worktreeReservationConflict(lifecycleIdentity, worktreeIntent);
					if (conflict) return { kind: "worktree_in_use", claim: cloneClaim(conflict) };
				}
				const rotated: SpawnClaimV2 = {
					...current,
					...(current.worktree === undefined && worktreeIntent !== undefined
						? { worktree: { ...worktreeIntent } }
						: {}),
					preSendLease: { epoch: randomBytes(24).toString("base64url"), status: "owned" },
					updatedAt: claimTimestampAfter(current.updatedAt),
				};
				await this.#append(rotated, this.#authorities.get(lifecycleIdentity));
				this.#active.add(lifecycleIdentity);
				return { kind: "owner", claim: cloneClaim(rotated), recovery: true };
			}
			if (current.state === "uncertain") return { kind: "terminal_uncertain", claim: cloneClaim(current) };
			if (current.state === "accepted" || current.state === "pre_send_rejected" || current.state === "closed")
				return { kind: "terminal", claim: cloneClaim(current) };
			return { kind: "replay", claim: cloneClaim(current) };
		});
	}

	/**
	 * Fsyncs one allowlisted state edge. Callers cannot patch claims in place,
	 * which prevents a retry from downgrading a handoff-capable state.
	 */
	async persistTransition(
		lifecycleIdentity: string,
		transition: SpawnClaimTransition,
		authorize?: () => void,
	): Promise<SpawnAuthorityTransitionResult> {
		return await this.#serial(async () => {
			const current = this.#latest.get(lifecycleIdentity);
			if (!current) throw new SpawnAuthorityTransitionError("claim_not_found");
			if (current.claimId !== transition.claimId || current.state !== transition.from)
				throw new SpawnAuthorityTransitionError("stale_transition");
			if (!TRANSITION_EDGES[current.state].includes(transition.to))
				throw new SpawnAuthorityTransitionError("illegal_transition");

			const currentAuthority = this.#authorities.get(lifecycleIdentity);
			let nextAuthority = currentAuthority;
			let next: SpawnClaimV2;
			switch (transition.to) {
				case "substrate_starting": {
					if (
						!isOpaque(transition.childId) ||
						transition.seed !== undefined ||
						transition.authority !== undefined ||
						transition.failure !== undefined ||
						(transition.substrateProof !== undefined && !isSpawnSubstrateProof(transition.substrateProof)) ||
						(current.state === "prepared" && transition.substrateProof !== undefined) ||
						(current.state === "substrate_starting" && transition.substrateProof === undefined) ||
						(current.state === "substrate_starting" && transition.childId !== current.childId) ||
						(current.state === "prepared" &&
							transition.launchCwd !== undefined &&
							!isLaunchCwd(transition.launchCwd)) ||
						(current.state === "substrate_starting" && transition.launchCwd !== undefined)
					)
						throw new SpawnAuthorityTransitionError("invalid_transition");
					next = {
						...current,
						state: "substrate_starting",
						childId: transition.childId,
						...(transition.launchCwd === undefined ? {} : { launchCwd: transition.launchCwd }),
						...(transition.substrateProof === undefined ? {} : { substrateProof: transition.substrateProof }),
					};
					break;
				}
				case "authority_active": {
					const authority = transition.authority;
					if (
						!isOpaque(transition.childId) ||
						!isSpawnAuthorityV1(authority) ||
						authority.claimId !== current.claimId ||
						authority.lifecycleIdentity !== current.lifecycleIdentity ||
						(current.parentRootSessionId !== undefined &&
							(authority.ownerKind !== "parent" ||
								authority.ownerSessionId !== (current.parentSessionId ?? current.parentRootSessionId))) ||
						authority.childId !== transition.childId ||
						authority.closeState !== "active" ||
						current.childId !== transition.childId ||
						transition.seed !== undefined
					)
						throw new SpawnAuthorityTransitionError("invalid_transition");
					nextAuthority = authority;
					next = {
						...current,
						state: "authority_active",
						authorityRef: authority.authorityId,
					};
					break;
				}
				case "seed_prepared": {
					if (
						!matchingAuthority(current, currentAuthority) ||
						!isSeed(transition.seed) ||
						transition.seed.phase !== "prepared" ||
						transition.childId !== undefined ||
						transition.authority !== undefined
					)
						throw new SpawnAuthorityTransitionError("invalid_transition");
					next = { ...current, state: "seed_prepared", seed: transition.seed };
					break;
				}
				case "dispatching": {
					if (
						currentAuthority === undefined ||
						!matchingAuthority(current, currentAuthority) ||
						currentAuthority.closeState !== "active" ||
						current.preSendLease?.status !== "owned" ||
						!isOpaque(transition.leaseEpoch) ||
						transition.leaseEpoch !== current.preSendLease.epoch ||
						!isSeed(transition.seed) ||
						transition.seed.phase !== "dispatching" ||
						!current.seed ||
						!sameSeedIdentity(current.seed, transition.seed) ||
						transition.childId !== undefined ||
						transition.authority !== undefined
					)
						throw new SpawnAuthorityTransitionError("invalid_transition");
					next = {
						...current,
						state: "dispatching",
						preSendLease: { ...current.preSendLease, status: "consumed" },
						seed: transition.seed,
					};
					break;
				}
				case "accepted": {
					if (
						!matchingAuthority(current, currentAuthority) ||
						current.preSendLease?.status !== "consumed" ||
						!current.seed ||
						!isSeed(transition.seed) ||
						transition.seed.phase !== "accepted" ||
						!sameSeedIdentity(current.seed, transition.seed) ||
						transition.childId !== undefined ||
						transition.authority !== undefined
					)
						throw new SpawnAuthorityTransitionError("invalid_transition");
					next = { ...current, state: "accepted", seed: transition.seed };
					break;
				}
				case "pre_send_rejected": {
					if (current.state === "dispatching" && transition.provenNoHandoff !== true)
						throw new SpawnAuthorityTransitionError("invalid_transition");
					if (
						transition.childId !== undefined ||
						transition.authority !== undefined ||
						(transition.failure !== undefined && !isSpawnSubstrateFailure(transition.failure))
					)
						throw new SpawnAuthorityTransitionError("invalid_transition");
					if (current.seed) {
						if (
							!isSeed(transition.seed) ||
							transition.seed.phase !== "pre_send_rejected" ||
							!sameSeedIdentity(current.seed, transition.seed)
						)
							throw new SpawnAuthorityTransitionError("invalid_transition");
						next = { ...current, state: "pre_send_rejected", seed: transition.seed, failure: transition.failure };
					} else {
						if (transition.seed !== undefined) throw new SpawnAuthorityTransitionError("invalid_transition");
						next = {
							...current,
							state: "pre_send_rejected",
							...(transition.failure === undefined ? {} : { failure: transition.failure }),
						};
					}
					break;
				}
				case "uncertain": {
					if (
						transition.childId !== undefined ||
						transition.authority !== undefined ||
						(transition.failure !== undefined && !isSpawnSubstrateFailure(transition.failure))
					)
						throw new SpawnAuthorityTransitionError("invalid_transition");
					if (current.seed) {
						if (
							!isSeed(transition.seed) ||
							transition.seed.phase !== "uncertain" ||
							!sameSeedIdentity(current.seed, transition.seed)
						)
							throw new SpawnAuthorityTransitionError("invalid_transition");
						next = {
							...current,
							state: "uncertain",
							seed: transition.seed,
							...(transition.failure === undefined ? {} : { failure: transition.failure }),
						};
					} else {
						if (transition.seed !== undefined) throw new SpawnAuthorityTransitionError("invalid_transition");
						next = {
							...current,
							state: "uncertain",
							...(transition.failure === undefined ? {} : { failure: transition.failure }),
						};
					}
					break;
				}
				case "closed": {
					if (transition.childId !== undefined || transition.seed !== undefined)
						throw new SpawnAuthorityTransitionError("invalid_transition");
					if (currentAuthority) {
						const authority = transition.authority;
						if (
							!isSpawnAuthorityV1(authority) ||
							!sameAuthorityBinding(currentAuthority, authority) ||
							authority.closeState !== "closed" ||
							authority.updatedAt <= currentAuthority.updatedAt
						)
							throw new SpawnAuthorityTransitionError("invalid_transition");
						nextAuthority = authority;
					} else if (transition.authority !== undefined)
						throw new SpawnAuthorityTransitionError("invalid_transition");
					next = { ...current, state: "closed" };
					break;
				}
				case "prepared":
					throw new SpawnAuthorityTransitionError("illegal_transition");
			}
			next = { ...next, updatedAt: claimTimestampAfter(current.updatedAt) };
			if (!isSpawnClaimV2(next) || (nextAuthority !== undefined && !matchingAuthority(next, nextAuthority)))
				throw new SpawnAuthorityTransitionError("invalid_transition");
			await this.#append(next, nextAuthority, authorize);
			return {
				claim: cloneClaim(next),
				...(nextAuthority === undefined ? {} : { authority: cloneAuthority(nextAuthority)! }),
			};
		});
	}

	/** Persists only an exact authority lifecycle update, never a proof replacement. */
	async persistAuthority(
		lifecycleIdentity: string,
		authority: SpawnAuthorityV1,
	): Promise<SpawnAuthorityTransitionResult> {
		return await this.#serial(async () => {
			const current = this.#latest.get(lifecycleIdentity);
			const prior = this.#authorities.get(lifecycleIdentity);
			if (!current || !prior) throw new SpawnAuthorityTransitionError("claim_not_found");
			if (
				!isSpawnAuthorityV1(authority) ||
				!matchingAuthority(current, authority) ||
				!sameAuthorityBinding(prior, authority) ||
				authority.updatedAt <= prior.updatedAt ||
				!this.#allowedAuthorityUpdate(prior, authority)
			)
				throw new SpawnAuthorityTransitionError("invalid_transition");
			const next = { ...current, updatedAt: claimTimestampAfter(current.updatedAt) };
			await this.#append(next, authority);
			return { claim: cloneClaim(next), authority: cloneAuthority(authority)! };
		});
	}

	/** Records an observed Q26 status without reopening or changing a state edge. */
	async persistSeedObservation(
		lifecycleIdentity: string,
		seed: SeedDeliveryV2,
	): Promise<SpawnAuthorityTransitionResult> {
		return await this.#serial(async () => {
			const current = this.#latest.get(lifecycleIdentity);
			const authority = this.#authorities.get(lifecycleIdentity);
			if (!current?.seed || !matchingAuthority(current, authority))
				throw new SpawnAuthorityTransitionError("claim_not_found");
			if (
				!isSeed(seed) ||
				seed.phase !== current.seed.phase ||
				!sameSeedIdentity(current.seed, seed) ||
				(seed.observedAt !== undefined &&
					current.seed.observedAt !== undefined &&
					seed.observedAt < current.seed.observedAt)
			)
				throw new SpawnAuthorityTransitionError("invalid_transition");
			const next = { ...current, seed, updatedAt: claimTimestampAfter(current.updatedAt) };
			if (!isSpawnClaimV2(next)) throw new SpawnAuthorityTransitionError("invalid_transition");
			await this.#append(next, authority);
			return { claim: cloneClaim(next), authority: cloneAuthority(authority)! };
		});
	}

	async releaseOwner(lifecycleIdentity: string): Promise<void> {
		await this.#serial(async () => this.#active.delete(lifecycleIdentity));
	}

	#allowedAuthorityUpdate(prior: SpawnAuthorityV1, next: SpawnAuthorityV1): boolean {
		if (next.orphanedAt !== undefined && prior.orphanedAt !== undefined && next.orphanedAt < prior.orphanedAt)
			return false;
		if (
			next.orphanRecoveredAt !== undefined &&
			next.orphanedAt !== undefined &&
			next.orphanRecoveredAt < next.orphanedAt
		)
			return false;
		switch (prior.closeState) {
			case "active":
				return (
					next.closeState === "active" || next.closeState === "close_requested" || next.closeState === "uncertain"
				);
			case "close_requested":
				return (
					next.closeState === "close_requested" || next.closeState === "closed" || next.closeState === "uncertain"
				);
			case "uncertain":
				return next.closeState === "uncertain" || next.closeState === "closed";
			case "closed":
				return false;
		}
	}

	async #append(claim: SpawnClaimV2, authority?: SpawnAuthorityV1, authorize?: () => void): Promise<void> {
		if (!isSpawnClaimV2(claim) || (authority !== undefined && !matchingAuthority(claim, authority)))
			throw new Error("Refusing to persist invalid spawn authority evidence.");
		const write: SpawnAuthorityDurableWrite = { claim, ...(authority === undefined ? {} : { authority }) };
		const row: StoredClaim = { version: 1, ...write, integrity: claimIntegrity(this.#identityKey, claim, authority) };
		const publish = (): void => {
			authorize?.();
			this.#latest.set(claim.lifecycleIdentity, claim);
			if (authority) this.#authorities.set(claim.lifecycleIdentity, authority);
			else this.#authorities.delete(claim.lifecycleIdentity);
		};
		await this.#appendRow(row, write, authorize ? publish : undefined);
		if (!authorize) publish();
	}

	async #appendRow(row: unknown, write?: SpawnAuthorityDurableWrite, publish?: () => void): Promise<void> {
		// The row is appended before the durability barrier, so a barrier failure
		// can leave a physically written line that in-memory state never accepted.
		// A retry would then append a second row for the same claim and reopen
		// would reject the whole journal as invalid history. Roll back to the
		// pre-write length instead, so a failed append leaves no trace at all.
		let priorSize = 0;
		try {
			priorSize = (await fs.stat(this.#file)).size;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const handle = await fs.open(
			this.#file,
			fsSync.constants.O_WRONLY | fsSync.constants.O_APPEND | fsSync.constants.O_CREAT,
			0o600,
		);
		let rollbackFailed = false;
		try {
			try {
				await handle.writeFile(`${canonicalJson(row)}\n`);
				if (write) await this.#options.beforeSyncForTest?.(write);
				await handle.sync();
				// The parent-directory barrier belongs INSIDE the rolled-back region:
				// a throw here would otherwise leave a durable row that in-memory
				// state never accepted, and the retry would append a duplicate that
				// makes the journal unreopenable.
				if (write) await this.#options.beforeDirectorySyncForTest?.(write);
				// Windows cannot open or flush a directory handle; the appended row is
				// still flushed above. Same rule as lifecycle-ledger.ts #syncDirectory.
				if (process.platform !== "win32") {
					const directory = await fs.open(path.dirname(this.#file), fsSync.constants.O_RDONLY);
					try {
						await directory.sync();
					} finally {
						await directory.close();
					}
				}
				if (publish) {
					if (write) await this.#options.afterSyncForTest?.(write);
					// The final authorization and visibility change have no await between them.
					// Revocation while fsync was pending rolls the unpublished record back.
					publish();
				}
			} catch (error) {
				try {
					await handle.truncate(priorSize);
					await handle.sync();
				} catch {
					// A failed rollback may leave a partial row behind. Surface that
					// instead of reporting only the original fault, because the journal
					// can no longer be assumed clean.
					rollbackFailed = true;
				}
				if (rollbackFailed)
					throw new Error("Spawn authority journal append failed and its rollback could not be completed.");
				throw error;
			}
		} finally {
			await handle.close();
		}
		if (write && !publish) await this.#options.afterSyncForTest?.(write);
	}

	async #serial<T>(operation: () => Promise<T>): Promise<T> {
		return await withSpawnAuthorityFileLock(this.#file, async () => {
			const prior = this.#tail;
			const completion = Promise.withResolvers<void>();
			this.#tail = prior.then(() => completion.promise);
			await prior;
			try {
				return await operation();
			} finally {
				completion.resolve();
			}
		});
	}
}
