import { isEmbeddedCompiledModule } from "@gajae-code/utils/env";
import type { SecretEntry } from "../../secrets";
import type { ArtifactAcceptanceTarget, HostedArtifactAcceptanceTarget } from "./artifact-acceptance";
import { guardDiscoveryDelivery } from "./artifact-discovery";
import { type ArtifactGroupIdentity, validateArtifactGroupIdentity } from "./artifact-group-record";
import { captureHostedArtifactState } from "./artifact-host-checkpoint";
import type { ManagedDirectoryRoot } from "./managed-session-storage";

/** Trusted, separately granted search permission for one final offline transaction.
 * Revoke when the session, final mapping, approval set or masking policy changes. */
export interface AcceptedArtifactSearchScope {
	readonly target: ArtifactAcceptanceTarget | HostedArtifactAcceptanceTarget;
	readonly transaction: ArtifactGroupIdentity;
	readonly approvedIds: readonly number[];
	readonly plainSecrets: readonly string[];
	readonly isCurrent: () => boolean;
}

export interface AcceptedSearchRequest {
	readonly hosted: {
		readonly host: ManagedDirectoryRoot;
		readonly transcripts: ManagedDirectoryRoot;
		readonly name: string;
	} | null;
	readonly parent: ManagedDirectoryRoot;
	readonly witness: ManagedDirectoryRoot;
	readonly transcripts: ManagedDirectoryRoot;
	readonly sessionId: string;
	readonly generation: string;
	readonly attemptId: string;
	readonly name: string;
	readonly transcriptId: string;
	readonly transaction: ArtifactGroupIdentity;
	readonly approvedIds: readonly number[];
	readonly secretEntries: readonly SecretEntry[];
	readonly query: string;
}

export interface AcceptedSearchResult {
	readonly kind: "exact" | "fulltext";
	readonly hits: readonly { readonly id: string; readonly snippet: string }[];
}

// One extra worker, independent of the exact reader's slots. Do not queue
// bodies or return the slot on cancellation until the thread actually exits.
let active = false;

function snapshot<T>(input: readonly T[], limit: number): T[] {
	if (!Array.isArray(input)) throw new Error("artifact_search_refused");
	const length = input.length;
	if (!Number.isSafeInteger(length) || length < 0 || length > limit) throw new Error("artifact_search_refused");
	const result: T[] = [];
	for (let i = 0; i < length; i++) result.push(input[i]);
	return result;
}

function snapshotSecretEntries(plainSecrets: readonly string[], secretEntries: readonly SecretEntry[]): SecretEntry[] {
	const plain = snapshot(plainSecrets, 256);
	const extra = snapshot(secretEntries, 256);
	const result: SecretEntry[] = [];
	const seen = new Set<string>();
	let total = 0;
	const add = (entry: SecretEntry): void => {
		const key = `${entry.type}\0${entry.content}\0${entry.flags ?? ""}`;
		if (seen.has(key)) return;
		seen.add(key);
		total += entry.content.length;
		if (total > 16384 || result.length >= 256) throw new Error("artifact_search_refused");
		result.push(entry);
	};
	for (const content of plain) {
		if (typeof content !== "string" || content.length > 16384 || !content.isWellFormed())
			throw new Error("artifact_search_refused");
		add({ type: "plain", content });
	}
	for (const entry of extra) {
		if (
			entry === null ||
			typeof entry !== "object" ||
			(entry.type !== "plain" && entry.type !== "regex") ||
			typeof entry.content !== "string" ||
			entry.content.length > 16384 ||
			!entry.content.isWellFormed() ||
			(entry.flags !== undefined &&
				(typeof entry.flags !== "string" || entry.flags.length > 16 || !entry.flags.isWellFormed()))
		)
			throw new Error("artifact_search_refused");
		add(
			entry.flags === undefined
				? { type: entry.type, content: entry.content }
				: { type: entry.type, content: entry.content, flags: entry.flags },
		);
	}
	return result;
}

/** One disposable index per query. The owner excludes writers and GC for the
 * whole operation and rechecks its lease again at any later delivery boundary. */
export async function searchAcceptedArtifacts(
	scope: AcceptedArtifactSearchScope,
	query: string,
	signal: AbortSignal,
	secretEntries: readonly SecretEntry[],
): Promise<AcceptedSearchResult> {
	signal.throwIfAborted();
	if (active) throw new Error("artifact_search_busy");
	const { target, isCurrent } = scope;
	const { transcripts, name, transcriptId } = target;
	const authority =
		"owner" in target
			? { kind: "hosted" as const, source: { ...target.owner } }
			: { kind: "private" as const, source: target };
	const owner = authority.kind === "hosted" ? authority.source : null;
	const { parent, witness, sessionId, generation, attemptId } = authority.source;
	let checkpoint: (() => void) | undefined;
	const check = () => {
		signal.throwIfAborted();
		try {
			if (isCurrent() !== true) throw new Error("artifact_search_scope_revoked");
			parent.verifyRootSecurity();
			witness.verifyRootSecurity();
			transcripts.verifyRootSecurity();
			if (owner) {
				if (checkpoint) checkpoint();
				else {
					const state = captureHostedArtifactState(owner);
					if (state.generation !== generation) throw new Error("artifact_search_scope_revoked");
					checkpoint = state.check;
				}
			}
		} catch {
			throw new Error("artifact_search_scope_revoked");
		}
		signal.throwIfAborted();
	};
	const approvedIds = snapshot(scope.approvedIds, 64);
	if (
		process.platform !== "linux" ||
		typeof query !== "string" ||
		query.length > 512 ||
		approvedIds.some(id => !Number.isSafeInteger(id) || id < 0 || Object.is(id, -0))
	)
		throw new Error("artifact_search_refused");
	if (!Array.isArray(secretEntries)) throw new Error("artifact_search_refused");
	const policy = snapshotSecretEntries(scope.plainSecrets, secretEntries);
	if (
		[sessionId, generation, attemptId, name, transcriptId, ...(owner ? [owner.name] : [])].some(
			value => typeof value !== "string" || value.length > 1024,
		)
	)
		throw new Error("artifact_search_refused");
	const request: AcceptedSearchRequest = {
		hosted: owner
			? {
					host: owner.host.subtreeRootAuthority,
					transcripts: owner.transcripts.subtreeRootAuthority,
					name: owner.name,
				}
			: null,
		parent: parent.subtreeRootAuthority,
		witness: witness.subtreeRootAuthority,
		transcripts: transcripts.subtreeRootAuthority,
		sessionId,
		generation,
		attemptId,
		name,
		transcriptId,
		transaction: validateArtifactGroupIdentity(scope.transaction),
		approvedIds,
		secretEntries: policy,
		query,
	};
	check();
	if (active) throw new Error("artifact_search_busy");
	const worker = isEmbeddedCompiledModule()
		? new Worker("./packages/coding-agent/src/session/internal/accepted-artifact-search-worker.ts", {
				type: "module",
			})
		: new Worker(new URL("./accepted-artifact-search-worker.ts", import.meta.url).href, { type: "module" });
	active = true;
	// The caller can release exclusive custody as soon as its await settles.
	// Termination requests alone do not stop a native read already in progress.
	const closed = Promise.withResolvers<void>();
	let response: AcceptedSearchResult | null = null;
	let failure: { reason: unknown } | undefined;
	const stop = (reason: unknown) => {
		failure ??= { reason };
		worker.terminate();
	};
	const fail = () => stop(new Error("artifact_search_refused"));
	const abort = () => stop(signal.reason);
	worker.addEventListener("close", () => closed.resolve(), { once: true });
	try {
		worker.onerror = fail;
		worker.onmessageerror = fail;
		worker.onmessage = event => {
			response = event.data;
			worker.terminate();
		};
		signal.addEventListener("abort", abort, { once: true });
		worker.postMessage(request);
	} catch {
		fail();
	}
	await closed.promise;
	active = false;
	signal.removeEventListener("abort", abort);
	if (failure) throw failure.reason;
	if (!response) throw new Error("artifact_search_refused");
	check();
	if (owner) {
		// Keep the same checkpoint through the tool wrapper, never in serialized output.
		guardDiscoveryDelivery(response, () => {
			try {
				check();
				return true;
			} catch {
				return false;
			}
		});
	}
	return response;
}
