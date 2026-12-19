import { createHash } from "node:crypto";
import * as path from "node:path";
import { isCanonicalSessionId } from "./session-id";

/** Versioned durable parent→child spawn relation. Fork provenance remains separate. */
export const SPAWN_RELATION_VERSION = 1 as const;
export const SUBSESSION_LINK_CUSTOM_TYPE = "subsession_link" as const;
export const MAX_RETAINED_SPAWN_RELATIONS = 256;

export interface SpawnRelationWorktreeV1 {
	readonly path: string;
	readonly name?: string;
	readonly branch?: string;
	readonly created?: boolean;
	readonly reused?: boolean;
}

export interface SpawnRelationWorkspaceV1 {
	readonly cwd: string;
	readonly worktreeRoot: string | null;
	readonly worktree?: SpawnRelationWorktreeV1;
}

export interface SpawnRelationV1 {
	readonly version: typeof SPAWN_RELATION_VERSION;
	readonly relationId: string;
	readonly parentSessionId: string;
	readonly rootSessionId: string;
	readonly childSessionId: string;
	readonly label?: string;
	readonly spawningToolCallId?: string;
	readonly createdAt: number;
	readonly workspace: SpawnRelationWorkspaceV1;
}

function opaque(value: unknown, max = 512): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= max;
}

function identifier(value: unknown, max = 512): value is string {
	return opaque(value, max) && !/[\x00-\x1f\x7f]/.test(value);
}

function timestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Absolute locator syntax independent of the host OS that reads a persisted record. */
export function isPersistedAbsolutePath(value: string): boolean {
	return path.posix.isAbsolute(value) || path.win32.isAbsolute(value);
}

function validWorktree(value: unknown): value is SpawnRelationWorktreeV1 {
	const worktree = record(value);
	if (!worktree) return false;
	if (
		!Object.keys(worktree).every(
			key => key === "path" || key === "name" || key === "branch" || key === "created" || key === "reused",
		) ||
		!opaque(worktree.path, 4096) ||
		!isPersistedAbsolutePath(worktree.path) ||
		(worktree.name !== undefined && !opaque(worktree.name, 256)) ||
		(worktree.branch !== undefined && !opaque(worktree.branch, 256)) ||
		(worktree.created !== undefined && typeof worktree.created !== "boolean") ||
		(worktree.reused !== undefined && typeof worktree.reused !== "boolean")
	)
		return false;
	return true;
}

function validWorkspace(value: unknown): value is SpawnRelationWorkspaceV1 {
	const workspace = record(value);
	if (
		!workspace ||
		!Object.keys(workspace).every(key => key === "cwd" || key === "worktreeRoot" || key === "worktree")
	)
		return false;
	return (
		opaque(workspace.cwd, 4096) &&
		isPersistedAbsolutePath(workspace.cwd) &&
		(workspace.worktreeRoot === null ||
			(opaque(workspace.worktreeRoot, 4096) && isPersistedAbsolutePath(workspace.worktreeRoot))) &&
		(workspace.worktree === undefined || validWorktree(workspace.worktree))
	);
}

export function isSpawnRelationV1(value: unknown): value is SpawnRelationV1 {
	const relation = record(value);
	if (
		!relation ||
		!Object.keys(relation).every(
			key =>
				key === "version" ||
				key === "relationId" ||
				key === "parentSessionId" ||
				key === "rootSessionId" ||
				key === "childSessionId" ||
				key === "label" ||
				key === "spawningToolCallId" ||
				key === "createdAt" ||
				key === "workspace",
		) ||
		relation.version !== SPAWN_RELATION_VERSION ||
		!identifier(relation.relationId) ||
		!identifier(relation.parentSessionId) ||
		!identifier(relation.rootSessionId) ||
		typeof relation.childSessionId !== "string" ||
		!isCanonicalSessionId(relation.childSessionId) ||
		(relation.label !== undefined && !opaque(relation.label, 256)) ||
		(relation.spawningToolCallId !== undefined && !opaque(relation.spawningToolCallId, 256)) ||
		!timestamp(relation.createdAt) ||
		!validWorkspace(relation.workspace)
	)
		return false;
	return true;
}

export function cloneSpawnRelation(relation: SpawnRelationV1): SpawnRelationV1 {
	return {
		...relation,
		workspace: {
			...relation.workspace,
			...(relation.workspace.worktree === undefined ? {} : { worktree: { ...relation.workspace.worktree } }),
		},
	};
}

/** Reads the newest deduplicated durable parent transcript links, bounded and order-stable. */
export function readSubsessionLinks(
	entries: readonly { readonly type?: unknown; readonly customType?: unknown; readonly data?: unknown }[],
): readonly SpawnRelationV1[] {
	const byId = new Map<string, SpawnRelationV1>();
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry?.type !== "custom" || entry.customType !== SUBSESSION_LINK_CUSTOM_TYPE) continue;
		if (!isSpawnRelationV1(entry.data)) continue;
		if (!byId.has(entry.data.relationId)) byId.set(entry.data.relationId, cloneSpawnRelation(entry.data));
		if (byId.size >= MAX_RETAINED_SPAWN_RELATIONS) break;
	}
	return [...byId.values()].sort((left, right) => left.createdAt - right.createdAt);
}

export function relationMatchesChild(relation: SpawnRelationV1, childSessionId: string): boolean {
	return relation.childSessionId === childSessionId;
}

/** Deterministic relation identity derived from the durable spawn lifecycle identity. */
export function spawnRelationId(lifecycleIdentity: string): string {
	return createHash("sha256").update("gjc-spawn-relation-v1\0").update(lifecycleIdentity).digest("hex").slice(0, 32);
}
