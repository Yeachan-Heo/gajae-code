import { type AttemptScope, attemptScopesEqual } from "@gajae-code/agent-core/attempt-scope";
import type { ImageContent } from "@gajae-code/ai/core";
import type { AgentSession, PromptOptions } from "../session/agent-session";
import { getSessionMessageEntryId, type SessionManager, type SessionRevisionNode } from "../session/session-manager";
import { PromptImageUploadStore, retirePromptImageReservation } from "./host/prompt-image-upload";
import {
	normalizeSdkRevisionInput,
	type SdkRevisionInput,
	type SdkRevisionResult,
	validRevisionEntryId,
} from "./protocol/revision-contracts";

export { SDK_REVISION_MAX_BODY_CHARS, type SdkRevisionResult } from "./protocol/revision-contracts";

export type SdkRevisionErrorCode =
	| "invalid_input"
	| "busy"
	| "resource_gone"
	| "revision_cancelled"
	| "revision_not_applied"
	| "revision_failed"
	| "provider_failed";

const ERROR_MESSAGES: Record<SdkRevisionErrorCode, string> = {
	invalid_input: "Revision requires valid session and prompt IDs, and either a selection or bounded text and images.",
	busy: "Session is not idle for a prompt revision.",
	resource_gone: "The revision session or active branch has changed.",
	revision_cancelled: "The prompt revision was cancelled.",
	revision_not_applied: "The prompt revision did not produce a replacement and assistant response.",
	revision_failed: "The prompt revision could not complete.",
	provider_failed: "The revision provider request failed.",
};

/** Deliberately excludes provider errors, transcript text, and filesystem paths. */
export class SdkRevisionError extends Error {
	constructor(
		readonly code: SdkRevisionErrorCode,
		readonly rollbackFailed = false,
	) {
		super(ERROR_MESSAGES[code]);
		this.name = "SdkRevisionError";
	}
}

/** Host-owned options, never read from the public operation's input. */
export interface SdkRevisionRuntimeOptions {
	sdkRunCapability?: unknown;
	onRunAccepted?: PromptOptions["onRunAccepted"];
	onPreflightAcceptCommit?: PromptOptions["onPreflightAcceptCommit"];
}

export type EmbeddedRevisionInput =
	| Omit<Extract<SdkRevisionInput, { action?: "edit" }>, "sessionId">
	| Omit<Extract<SdkRevisionInput, { action: "select" }>, "sessionId">;
export type EmbeddedRevisionOptions = Pick<SdkRevisionRuntimeOptions, "onRunAccepted" | "onPreflightAcceptCommit">;

/** Answered sibling prompt revisions; identifiers are exact transcript entry IDs. */
export interface EmbeddedPromptRevision {
	index: number;
	count: number;
	previous?: string;
	next?: string;
}

// Retain admission across navigation, normal prompt execution, and persistence.
// A replacement Host control object must not admit a second revision of this session.
const revisions = new WeakSet<AgentSession>();

/** Presentation metadata only; never authority to discover or open a transcript. */
export interface SdkSessionView {
	sessionId: string;
	leafEntryId: string | null;
}

function validSessionView(value: unknown): value is SdkSessionView {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return false;
	const fields = Reflect.ownKeys(value);
	if (
		fields.length !== 2 ||
		!fields.includes("sessionId") ||
		!fields.includes("leafEntryId") ||
		!Object.hasOwn(Object.getOwnPropertyDescriptor(value, "sessionId") ?? {}, "value") ||
		!Object.hasOwn(Object.getOwnPropertyDescriptor(value, "leafEntryId") ?? {}, "value")
	)
		return false;
	const view = value as Record<string, unknown>;
	return (
		validRevisionEntryId(view.sessionId) &&
		/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(view.sessionId) &&
		(view.leafEntryId === null || validRevisionEntryId(view.leafEntryId))
	);
}

/** Capture only an idle, live cursor. Hosts persist this DTO, not inferred chronology. */
export function captureSessionView(session: AgentSession): SdkSessionView {
	if (revisions.has(session)) throw new SdkRevisionError("busy");
	idle(session);
	const manager = session.sessionManager;
	const view = { sessionId: session.sessionId, leafEntryId: manager.getLeafId() };
	if (!validSessionView(view) || (view.leafEntryId !== null && !manager.getEntry(view.leafEntryId)))
		throw new SdkRevisionError("resource_gone");
	return view;
}

/** Restore only within the supplied live session; never open, fork, append, or select a fallback. */
export async function restoreSessionView(session: AgentSession, view: SdkSessionView): Promise<SdkSessionView> {
	if (!validSessionView(view)) throw new SdkRevisionError("invalid_input");
	const { sessionId, leafEntryId } = view;
	if (session.sessionId !== sessionId) throw new SdkRevisionError("resource_gone");
	if (revisions.has(session)) throw new SdkRevisionError("busy");
	idle(session);
	const manager = session.sessionManager;
	const agent = session.agent;
	const file = manager.getSessionFile();
	const identity = manager.getSessionIdentityGeneration();
	const generation = session.sessionLifecycle.generation;
	const previousLeaf = manager.getLeafId();
	const managerId = manager.getSessionId();
	const before = manager.revisionSnapshot();
	if (leafEntryId !== null && !manager.getEntry(leafEntryId)) throw new SdkRevisionError("resource_gone");
	const changes = previousLeaf === leafEntryId ? 0 : 1;
	revisions.add(session);
	try {
		await session.restoreTreeLeaf(leafEntryId);
		const after = manager.revisionSnapshot();
		if (
			session.sessionLifecycle.disposed ||
			session.sessionManager !== manager ||
			session.agent !== agent ||
			session.sessionId !== sessionId ||
			manager.getSessionId() !== managerId ||
			manager.getSessionFile() !== file ||
			manager.getSessionIdentityGeneration() !== identity ||
			session.sessionLifecycle.generation !== generation + changes ||
			session.sessionLifecycle.transitioning ||
			manager.getLeafId() !== leafEntryId ||
			(leafEntryId !== null && !manager.getEntry(leafEntryId)) ||
			after.entry !== before.entry ||
			after.leaf !== before.leaf + changes ||
			after.headerExport !== before.headerExport ||
			after.label !== before.label ||
			after.replayMetadata !== before.replayMetadata
		)
			throw new SdkRevisionError("resource_gone");
		idle(session);
		return { sessionId, leafEntryId };
	} catch (error) {
		const rollbackFailed =
			!!error && typeof error === "object" && "rollbackFailed" in error && error.rollbackFailed === true;
		throw new SdkRevisionError(failure(error).code, rollbackFailed);
	} finally {
		revisions.delete(session);
	}
}

// Manager ownership prevents a successor session from inheriting remembered branches.
const rememberedLeaves = new WeakMap<
	SessionManager,
	{ identity: number; leaves: Map<string, string>; version: number }
>();
const MAX_REMEMBERED_PROMPTS = 4096;

function rememberedState(manager: SessionManager): {
	identity: number;
	leaves: Map<string, string>;
	version: number;
} {
	let state = rememberedLeaves.get(manager);
	const identity = manager.getSessionIdentityGeneration();
	if (!state || state.identity !== identity) {
		state = { identity, leaves: new Map(), version: 0 };
		rememberedLeaves.set(manager, state);
	}
	return state;
}

function branchLeaves(manager: SessionManager): Map<string, string> {
	return rememberedState(manager).leaves;
}

/** Read-only version of the remembered-leaf state for caches that project selection availability. */
function revisionMemoryVersion(manager: SessionManager): number {
	return rememberedState(manager).version;
}

function rememberBranch(manager: SessionManager): void {
	const leaf = manager.getLeafId();
	if (!leaf) return;
	const state = rememberedState(manager);
	const leaves = state.leaves;
	let changed = false;
	for (const entry of manager.getBranch()) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		leaves.delete(entry.id);
		leaves.set(entry.id, leaf);
		if (leaves.size > MAX_REMEMBERED_PROMPTS) leaves.delete(leaves.keys().next().value!);
		changed = true;
	}
	if (changed) state.version++;
}

type RevisionChildrenMap = ReadonlyMap<string | null, SessionRevisionNode[]>;

function revisionChildren(
	manager: SessionManager,
	parentId: string | null,
	children: RevisionChildrenMap | undefined,
): SessionRevisionNode[] | undefined {
	return children ? (children.get(parentId) ?? []) : manager.getRevisionChildren(parentId);
}

function selectionLeaf(manager: SessionManager, entryId: string, children?: RevisionChildrenMap): string | undefined {
	const remembered = branchLeaves(manager).get(entryId);
	if (remembered && branchAnswer(manager, entryId, remembered) === true) return remembered;
	const visited = new Set<string>();
	let current = entryId;
	while (!visited.has(current)) {
		visited.add(current);
		const siblings = revisionChildren(manager, current, children);
		if (!siblings) return undefined;
		const next = orderedRevisionEntries(siblings).at(-1);
		if (!next) break;
		current = next.id;
	}
	return current;
}

/** Undefined means the branch does not contain this prompt. */
function branchAnswer(manager: SessionManager, entryId: string, leaf: string): boolean | undefined {
	const visited = new Set<string>();
	let answered = false;
	let id: string | null = leaf;
	while (id && !visited.has(id)) {
		if (id === entryId) return answered;
		visited.add(id);
		const node = manager.getRevisionNode(id);
		if (!node) return undefined;
		if (node.role === "assistant") answered = true;
		id = node.parentId;
	}
	return undefined;
}

/** Read-only equivalent of the leaf a select of `entryId` would navigate to. */
function revisionSelectionLeaf(
	manager: SessionManager,
	entryId: string,
	children?: RevisionChildrenMap,
): string | undefined {
	const leaf = manager.getLeafId();
	if (leaf && branchAnswer(manager, entryId, leaf) === true) return leaf;
	return selectionLeaf(manager, entryId, children);
}

/** Whether selecting `entryId` would land on a branch with an assistant answer after it. */
function isRevisionSelectable(manager: SessionManager, entryId: string, children?: RevisionChildrenMap): boolean {
	const leaf = revisionSelectionLeaf(manager, entryId, children);
	return leaf !== undefined && branchAnswer(manager, entryId, leaf) === true && manager.canSelectRevisionLeaf(leaf);
}

const isUserPrompt = (entry: SessionRevisionNode): boolean => entry.role === "user";
const isConversation = (entry: SessionRevisionNode): boolean =>
	entry.type === "message" ||
	entry.type === "custom_message" ||
	entry.type === "compaction" ||
	entry.type === "branch_summary";

/** Oldest first, retaining manager order for ties and unreadable timestamps. */
function orderedRevisionEntries(entries: SessionRevisionNode[]): SessionRevisionNode[] {
	return entries
		.map((entry, order) => ({ entry, order, time: Date.parse(entry.timestamp) }))
		.sort((left, right) => {
			const elapsed = left.time - right.time;
			return (Number.isNaN(elapsed) ? 0 : elapsed) || left.order - right.order;
		})
		.map(item => item.entry);
}

const promptRevisionCache = new WeakMap<
	SessionManager,
	{
		identity: number;
		leaf: string | null;
		memoryVersion: number;
		entryRevision: number;
		leafRevision: number;
		children: RevisionChildrenMap | undefined;
		revisions: Map<string, EmbeddedPromptRevision | null>;
	}
>();

/** Project sibling prompt navigation without changing the session view or admitting a revision. */
export function getEmbeddedPromptRevision(session: AgentSession, entryId: string): EmbeddedPromptRevision | undefined {
	if (session.sessionLifecycle.disposed || session.sessionLifecycle.transitioning) return undefined;
	const manager = session.sessionManager;
	const identity = manager.getSessionIdentityGeneration();
	const leaf = manager.getLeafId();
	const memoryVersion = revisionMemoryVersion(manager);
	const snapshot = manager.revisionSnapshot();
	let cache = promptRevisionCache.get(manager);
	if (
		!cache ||
		cache.identity !== identity ||
		cache.leaf !== leaf ||
		cache.memoryVersion !== memoryVersion ||
		cache.entryRevision !== snapshot.entry ||
		cache.leafRevision !== snapshot.leaf
	) {
		cache = {
			identity,
			leaf,
			memoryVersion,
			entryRevision: snapshot.entry,
			leafRevision: snapshot.leaf,
			children: manager.getRevisionChildrenMap(),
			revisions: new Map(),
		};
		promptRevisionCache.set(manager, cache);
	}
	const children = cache.children;
	const cached = cache.revisions.get(entryId);
	if (cached !== undefined) return cached ? { ...cached } : undefined;
	const entry = manager.getRevisionNode(entryId);
	if (!entry || !isUserPrompt(entry)) return undefined;
	let anchor = entry.parentId;
	const ancestors = new Set<string>();
	while (anchor) {
		if (ancestors.has(anchor)) return undefined;
		ancestors.add(anchor);
		const parent = manager.getRevisionNode(anchor);
		if (!parent) return undefined;
		if (isConversation(parent)) break;
		anchor = parent.parentId;
	}
	const prompts: SessionRevisionNode[] = [];
	const initialPending = revisionChildren(manager, anchor, children);
	if (!initialPending) return undefined;
	const pending = [...initialPending];
	const visited = new Set<string>();
	for (let index = 0; index < pending.length; index++) {
		const candidate = pending[index]!;
		if (visited.has(candidate.id)) continue;
		visited.add(candidate.id);
		if (isUserPrompt(candidate)) prompts.push(candidate);
		else if (!isConversation(candidate)) {
			const descendants = revisionChildren(manager, candidate.id, children);
			if (!descendants) return undefined;
			for (const child of descendants) pending.push(child);
		}
	}
	if (prompts.length < 2) {
		cache.revisions.set(entryId, null);
		return undefined;
	}
	const revisions = orderedRevisionEntries(prompts).filter(
		prompt => (prompt.id === entryId && leaf === entryId) || isRevisionSelectable(manager, prompt.id, children),
	);
	const index = revisions.findIndex(prompt => prompt.id === entryId);
	const result =
		index < 0 || revisions.length < 2
			? undefined
			: {
					index,
					count: revisions.length,
					...(index > 0 ? { previous: revisions[index - 1]!.id } : {}),
					...(index < revisions.length - 1 ? { next: revisions[index + 1]!.id } : {}),
				};
	cache.revisions.set(entryId, result ?? null);
	return result ? { ...result } : undefined;
}

function idle(session: AgentSession): void {
	if (session.sessionLifecycle.disposed) throw new SdkRevisionError("resource_gone");
	if (
		session.isRevisionControlBusy ||
		session.sessionLifecycle.transitioning ||
		session.isAwaitingIdle ||
		session.isCompacting ||
		session.isBashRunning ||
		session.hasPendingBashMessages ||
		session.hasPendingPythonMessages ||
		session.queuedMessageCount > 0 ||
		session.agent.hasQueuedMessages()
	)
		throw new SdkRevisionError("busy");
}

function failure(error: unknown): SdkRevisionError {
	if (error instanceof SdkRevisionError) return error;
	const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
	if (error instanceof Error && (error.name === "PromptPreflightCancelledError" || error.name === "AbortError"))
		return new SdkRevisionError("revision_cancelled");
	if (code === "busy" || code === "resource_gone" || code === "invalid_input") return new SdkRevisionError(code);
	if (error instanceof Error && error.name === "AgentBusyError") return new SdkRevisionError("busy");
	return new SdkRevisionError("revision_failed");
}

/**
 * Trusted AgentSession service, not public operation authority. The Broker owns
 * authorization, lifecycle, and exact-run abort. Reuse the session's native
 * navigation and ordinary prompt engine; never fork or append a synthetic turn.
 */
export async function reviseSession(
	session: AgentSession,
	input: Record<string, unknown>,
	runtime: SdkRevisionRuntimeOptions = {},
): Promise<SdkRevisionResult> {
	const request = normalizeSdkRevisionInput(input);
	if (!request) throw new SdkRevisionError("invalid_input");
	const { sessionId, entryId } = request;
	if (session.sessionId !== sessionId) throw new SdkRevisionError("resource_gone");
	if (revisions.has(session)) throw new SdkRevisionError("busy");
	idle(session);

	// Capture every identity before the first asynchronous boundary. Navigation
	// advances the lifecycle generation once, but must not adopt another session.
	const manager = session.sessionManager;
	const managerId = manager.getSessionId();
	const file = manager.getSessionFile();
	const identity = manager.getSessionIdentityGeneration();
	const agent = session.agent;
	const generation = session.sessionLifecycle.generation;
	const target = manager.getEntry(entryId);
	if (target?.type !== "message" || target.message.role !== "user") throw new SdkRevisionError("invalid_input");
	if (request.action !== "select" && !manager.getBranch().some(entry => entry.id === entryId))
		throw new SdkRevisionError("resource_gone");
	const previousLeaf = manager.getLeafId();
	// Selection changes only the leaf. Its entry fence must not hydrate a bounded transcript.
	const entryRevision = manager.getRevisionTopologyVersion();
	const before = new Set(request.action === "select" ? [] : manager.getEntries().map(entry => entry.id));
	const sameIdentity = () =>
		!session.sessionLifecycle.disposed &&
		session.sessionManager === manager &&
		session.sessionId === sessionId &&
		session.agent === agent &&
		manager.getSessionId() === managerId &&
		manager.getSessionFile() === file &&
		manager.getSessionIdentityGeneration() === identity;
	const current = () => {
		if (!sameIdentity() || session.sessionLifecycle.generation !== generation + 1)
			throw new SdkRevisionError("resource_gone");
		if (session.sessionLifecycle.transitioning) throw new SdkRevisionError("busy");
	};
	const unchanged = () => {
		if (request.action === "select") return manager.getRevisionTopologyVersion() === entryRevision;
		const entries = manager.getEntries();
		return entries.length === before.size && entries.every(entry => before.has(entry.id));
	};

	// Resolve the selection leaf before rememberBranch can evict the remembered
	// continuation, so read-only projections and select observe the same target.
	const leafToSelect =
		request.action === "select"
			? revisionSelectionLeaf(manager, entryId, manager.getRevisionChildrenMap())
			: undefined;
	if (
		request.action === "select" &&
		(!leafToSelect || !branchAnswer(manager, entryId, leafToSelect) || !manager.canSelectRevisionLeaf(leafToSelect))
	)
		throw new SdkRevisionError("invalid_input");
	rememberBranch(manager);
	let imageReservation: { images: ImageContent[]; release: () => void } | undefined;
	let imageRunId: string | undefined;
	let navigationStarted = false;
	let acceptedScope: AttemptScope | undefined;
	let terminal: "completed" | "paused" | "cancelled" | "maintenance" | undefined;
	let awaitingJobs = false;
	let providerFailed = false;
	let replacementEntryId: string | undefined;
	let assistantEntryId: string | undefined;
	let terminalLeaf: string | null | undefined;
	let interfered = false;
	const unsubscribe = session.subscribe(event => {
		if (!sameIdentity() || !acceptedScope || !("scope" in event) || !event.scope || typeof event.scope !== "object")
			return;
		if (!attemptScopesEqual(event.scope, acceptedScope)) {
			if (event.type === "agent_start") interfered = true;
			return;
		}
		if (event.type === "message_end") {
			const id = getSessionMessageEntryId(event.message);
			if (id && event.message.role === "user" && replacementEntryId === undefined) replacementEntryId = id;
			if (id && event.message.role === "assistant") assistantEntryId = id;
		}
		if (event.type === "agent_end") {
			terminal = event.stopReason;
			awaitingJobs = event.pauseReason === "awaited_jobs";
			terminalLeaf = manager.getLeafId();
		}
		if (event.type === "agent_failed") providerFailed = true;
	});
	revisions.add(session);
	try {
		try {
			if (request.action !== "select" && request.images) {
				if (session.settings.get("images.blockImages") || !session.model?.input.includes("image"))
					throw new SdkRevisionError("invalid_input");
				const imageModel = session.model;
				const autoResize = session.settings.get("images.autoResize");
				const store = new PromptImageUploadStore(() => sameIdentity(), session);
				try {
					imageReservation = await store.prepareCanonicalImages("sdk-revision", request.images, { autoResize });
				} finally {
					store.close();
				}
				if (
					!sameIdentity() ||
					session.sessionLifecycle.generation !== generation ||
					manager.getLeafId() !== previousLeaf ||
					!unchanged()
				)
					throw new SdkRevisionError("resource_gone");
				if (
					session.model !== imageModel ||
					session.settings.get("images.autoResize") !== autoResize ||
					session.settings.get("images.blockImages")
				)
					throw new SdkRevisionError("busy");
				idle(session);
			}
			navigationStarted = true;
			if (leafToSelect) {
				const navigation = await session.navigateTree(leafToSelect, {
					includeTarget: true,
					summarize: false,
					boundedOnly: true,
				});
				if (!sameIdentity()) throw new SdkRevisionError("resource_gone");
				if (navigation.cancelled) throw new SdkRevisionError("revision_cancelled");
				// Selecting the already active leaf is a native no-op (no generation commit).
				const expectedGeneration = generation + (previousLeaf === leafToSelect ? 0 : 1);
				if (
					session.sessionLifecycle.generation !== expectedGeneration ||
					session.sessionLifecycle.transitioning ||
					manager.getLeafId() !== leafToSelect ||
					!unchanged() ||
					!branchAnswer(manager, entryId, leafToSelect)
				)
					throw new SdkRevisionError("resource_gone");
				idle(session);
				return { selected: true, status: "selected", sessionId, entryId, leafEntryId: leafToSelect };
			}
			const navigation = await session.navigateTree(entryId, { summarize: false });
			if (!sameIdentity()) throw new SdkRevisionError("resource_gone");
			if (navigation.cancelled) throw new SdkRevisionError("revision_cancelled");
			current();
			idle(session);
			if (manager.getLeafId() !== target.parentId || !unchanged()) throw new SdkRevisionError("resource_gone");

			const assertPreflightCurrent = () => {
				current();
				if (session.agent.state.isStreaming) throw new SdkRevisionError("busy");
				// Native admission can append metadata. Follow only that new suffix:
				// the first pre-existing node must still be the requested edit parent.
				let cursor = manager.getLeafId();
				const seen = new Set<string>();
				while (cursor !== target.parentId) {
					if (!cursor || before.has(cursor) || seen.has(cursor)) throw new SdkRevisionError("busy");
					seen.add(cursor);
					const node = manager.getRevisionNode(cursor);
					if (!node || node.role === "user" || node.role === "assistant") throw new SdkRevisionError("busy");
					cursor = node.parentId;
				}
			};
			const onPreflightAcceptCommit = runtime.onPreflightAcceptCommit;
			await session.prompt(request.body ?? "", {
				...(imageReservation ? { images: imageReservation.images } : {}),
				// An edit is user text, not permission to execute a slash command.
				expandPromptTemplates: false,
				...(runtime.sdkRunCapability !== undefined ? { sdkRunCapability: runtime.sdkRunCapability } : {}),
				...(onPreflightAcceptCommit
					? {
							onPreflightAcceptCommit: async () => {
								assertPreflightCurrent();
								const commitLeaf = manager.getLeafId();
								try {
									await onPreflightAcceptCommit();
								} catch (error) {
									// A host refusal is not a core busy signal; keep the native
									// admission retry loop from re-invoking the durable commit.
									throw failure(error);
								}
								assertPreflightCurrent();
								if (manager.getLeafId() !== commitLeaf) throw new SdkRevisionError("busy");
							},
						}
					: {}),
				onAttemptPreflight: assertPreflightCurrent,
				onRunAccepted: handle => {
					acceptedScope = handle.scope;
					imageRunId = String(handle.logicalRunId);
					terminal = undefined;
					awaitingJobs = false;
					terminalLeaf = undefined;
					providerFailed = false;
					return runtime.onRunAccepted?.(handle);
				},
				onPreflightAccepted: assertPreflightCurrent,
			});
			current();
			const completedLeaf = manager.getLeafId();
			const completedBranch = manager.getBranch().map(entry => entry.id);
			if (interfered || (terminalLeaf !== undefined && terminalLeaf !== completedLeaf))
				throw new SdkRevisionError("resource_gone");
			await session.awaitSessionSettlement();
			current();
			const settledBranch = manager.getBranch();
			if (
				interfered ||
				manager.getLeafId() !== completedLeaf ||
				settledBranch.length !== completedBranch.length ||
				settledBranch.some((entry, index) => entry.id !== completedBranch[index])
			)
				throw new SdkRevisionError("resource_gone");
			if (terminal === "cancelled") throw new SdkRevisionError("revision_cancelled");
			if (providerFailed) throw new SdkRevisionError("provider_failed");
			const branch = manager.getBranch();
			if (branch.some(entry => entry.id === entryId)) throw new SdkRevisionError("resource_gone");
			const replacement = branch.find(
				entry =>
					entry.id === replacementEntryId &&
					!before.has(entry.id) &&
					entry.type === "message" &&
					entry.message.role === "user",
			);
			const assistant = branch.find(
				entry =>
					entry.id === assistantEntryId &&
					!before.has(entry.id) &&
					entry.type === "message" &&
					entry.message.role === "assistant",
			);
			if (assistant?.type === "message" && assistant.message.role === "assistant") {
				if (assistant.message.stopReason === "error") throw new SdkRevisionError("provider_failed");
				if (assistant.message.stopReason === "aborted") throw new SdkRevisionError("revision_cancelled");
			} else {
				throw new SdkRevisionError("revision_not_applied");
			}
			// A turn that stopped to wait for background jobs it launched with `await` has applied the
			// edit as far as it can: the session is idle and the jobs' results start their own turn.
			const applied = terminal === "completed" || (terminal === "paused" && awaitingJobs);
			if (!replacement || !applied) throw new SdkRevisionError("revision_not_applied");
			return {
				sessionId,
				revised: true,
				entryId,
				replacementEntryId: replacement.id,
				assistantEntryId: assistant.id,
				status: "completed",
			};
		} catch (error) {
			// Never erase appended work, move a competing branch, or touch a successor.
			// includeTarget restores a previous user leaf exactly, not its editor parent.
			if (
				navigationStarted &&
				sameIdentity() &&
				session.sessionLifecycle.generation === generation + 1 &&
				!session.sessionLifecycle.transitioning &&
				!session.isRevisionControlBusy &&
				previousLeaf !== null &&
				manager.getLeafId() === (leafToSelect ?? target.parentId) &&
				unchanged()
			) {
				try {
					const restored = await session.navigateTree(previousLeaf, { summarize: false, includeTarget: true });
					if (!sameIdentity()) throw new SdkRevisionError("resource_gone");
					if (
						session.sessionLifecycle.generation !== generation + 2 ||
						session.sessionLifecycle.transitioning ||
						restored.cancelled ||
						manager.getLeafId() !== previousLeaf ||
						!unchanged()
					)
						throw new SdkRevisionError("revision_failed", true);
				} catch (restoreError) {
					if (!sameIdentity()) throw new SdkRevisionError("resource_gone");
					throw new SdkRevisionError(failure(restoreError).code, true);
				}
			}
			throw failure(error);
		}
	} finally {
		unsubscribe();
		revisions.delete(session);
		if (imageReservation) {
			if (imageRunId)
				retirePromptImageReservation(
					imageRunId,
					id => agent.resourceLedger.waitForSettlement(id, { graceMs: null }),
					() => true,
					imageReservation.release,
				);
			else imageReservation.release();
		}
	}
}
