import { randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	INHERITED_CONTEXT_INSTALL_V1,
	INHERITED_CONTEXT_INSTALL_V2,
	INHERITED_PROJECT_PLUGIN_POLICY,
	type InheritedContext,
	inheritedContextForVersion,
	isInheritedContext,
} from "../inherited-context";
import { readEndpoint, type SessionEndpoint } from "./master-capability";
import { type IndexedSession, isSessionAuthorityEligible, type SessionIndex } from "./session-index";

export interface ParentCapabilityChallenge {
	nonce: unknown;
	ownerSessionId: unknown;
	epoch: unknown;
	capability: unknown;
	cwd: unknown;
	contextRequired?: unknown;
	/** Negotiated inherited-context wire version requested by the live verifier. */
	contextVersion?: unknown;
}

export interface ParentCapabilityAnswer {
	ok: boolean;
	nonce: string;
	epoch: string;
	context?: InheritedContext;
}

/** Broker-private identity evidence, never a model-facing receipt. */
export interface VerifiedParentHost {
	ownerSessionId: string;
	ownerKind: "parent";
	ownerEndpointGeneration: number;
	ownerPid: number;
	ownerIncarnation: string;
	ownerCwd: string;
	ownerStateRoot: string;
	context?: InheritedContext;
}

const OPAQUE = /^[A-Za-z0-9_-]{32,128}$/;
const VERIFY_TIMEOUT_MS = 2_000;

export class ParentCapabilityUnsupportedError extends Error {
	constructor() {
		super("parent capability unsupported by host");
		this.name = "ParentCapabilityUnsupportedError";
	}
}

export class UnsupportedProjectPluginPolicyError extends Error {
	constructor(peer: "parent host" | "broker") {
		super(`unsupported_project_plugin_policy: update the ${peer} to support ${INHERITED_PROJECT_PLUGIN_POLICY}.`);
	}
}

export interface ParentCapabilityGrant {
	readonly epoch: string;
	readonly capability: string;
	revoke(): void;
	verify(input: ParentCapabilityChallenge): Promise<ParentCapabilityAnswer>;
}

export async function createParentCapabilityGrant(
	ownerSessionId: string,
	cwdRoot: string,
	isCurrent: () => boolean = () => true,
	getContext?: () => InheritedContext | Promise<InheritedContext>,
): Promise<ParentCapabilityGrant> {
	if (ownerSessionId.length === 0 || ownerSessionId.length > 256 || !path.isAbsolute(cwdRoot))
		throw new Error("Parent enrollment requires a session identity and absolute cwd root.");
	return new ParentCapabilityGrantImpl(ownerSessionId, await fs.realpath(cwdRoot), isCurrent, getContext);
}

/**
 * Process-local enrollment owned by trusted session bootstrap. Holding endpoint
 * credentials is not enrollment: a verifier must also prove this separate grant.
 * Revocation is synchronous and is rechecked after canonicalizing the requested cwd.
 */
class ParentCapabilityGrantImpl implements ParentCapabilityGrant {
	readonly #secret = randomBytes(32);
	readonly #ownerSessionId: string;
	readonly #cwdRoot: string;
	readonly #isCurrent: () => boolean;
	readonly #getContext: (() => InheritedContext | Promise<InheritedContext>) | undefined;
	readonly epoch = randomBytes(32).toString("base64url");
	#revoked = false;

	constructor(
		ownerSessionId: string,
		cwdRoot: string,
		isCurrent: () => boolean,
		getContext?: () => InheritedContext | Promise<InheritedContext>,
	) {
		this.#ownerSessionId = ownerSessionId;
		this.#cwdRoot = cwdRoot;
		this.#isCurrent = isCurrent;
		this.#getContext = getContext;
	}

	/** Trusted bootstrap only; never put this value in environment, tool input or receipts. */
	get capability(): string {
		if (this.#revoked) throw new Error("Parent enrollment has been revoked.");
		return this.#secret.toString("base64url");
	}

	revoke(): void {
		this.#revoked = true;
		this.#secret.fill(0);
	}

	async verify(input: ParentCapabilityChallenge): Promise<ParentCapabilityAnswer> {
		const denied: ParentCapabilityAnswer = { ok: false, nonce: "", epoch: "" };
		if (!this.#isCurrent()) this.revoke();
		if (
			this.#revoked ||
			input.ownerSessionId !== this.#ownerSessionId ||
			input.epoch !== this.epoch ||
			(input.contextVersion !== undefined && input.contextVersion !== 1 && input.contextVersion !== 2) ||
			typeof input.nonce !== "string" ||
			!OPAQUE.test(input.nonce) ||
			typeof input.capability !== "string" ||
			input.capability.length !== 43 ||
			typeof input.cwd !== "string" ||
			!path.isAbsolute(input.cwd)
		)
			return denied;
		const presented = Buffer.from(input.capability, "base64url");
		if (presented.length !== this.#secret.length || !timingSafeEqual(presented, this.#secret)) return denied;
		try {
			const cwd = await fs.realpath(input.cwd);
			if (!this.#isCurrent()) this.revoke();
			const relative = path.relative(this.#cwdRoot, cwd);
			if (this.#revoked || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
				return denied;
			if (input.contextRequired === true) {
				const context = await this.#getContext?.();
				// Revocation (including a committed CWD move) can land while the
				// parent-context callback awaits; never return success after it.
				if (!this.#isCurrent()) this.revoke();
				if (this.#revoked || !isInheritedContext(context)) return denied;
				return {
					ok: true,
					nonce: input.nonce,
					epoch: this.epoch,
					context: inheritedContextForVersion(context, input.contextVersion === 2 ? 2 : 1),
				};
			}
			return { ok: true, nonce: input.nonce, epoch: this.epoch };
		} catch {
			return denied;
		}
	}
}

function eligible(row: IndexedSession, ownerSessionId: string): boolean {
	return (
		row.sessionId === ownerSessionId &&
		row.endpointGeneration > 0 &&
		row.live &&
		!row.terminal &&
		!row.terminalUncertain &&
		isSessionAuthorityEligible(row) &&
		(row.hostIncarnation ?? row.processIncarnation) !== undefined
	);
}

function sameHost(left: IndexedSession, right: IndexedSession): boolean {
	return (
		left.sessionId === right.sessionId &&
		left.endpointGeneration === right.endpointGeneration &&
		left.pid === right.pid &&
		left.hostIncarnation === right.hostIncarnation &&
		left.processIncarnation === right.processIncarnation &&
		left.endpointMtimeMs === right.endpointMtimeMs &&
		left.endpointFileId === right.endpointFileId &&
		left.locator.cwd === right.locator.cwd &&
		left.locator.stateRoot === right.locator.stateRoot
	);
}

async function challengeHost(
	endpoint: SessionEndpoint,
	input: ParentCapabilityChallenge & { nonce: string; epoch: string },
): Promise<ParentCapabilityAnswer | undefined> {
	const result = Promise.withResolvers<ParentCapabilityAnswer | undefined>();
	let socket: WebSocket | undefined;
	let sent = false;
	const timer = setTimeout(() => result.resolve(undefined), VERIFY_TIMEOUT_MS);
	try {
		const url = new URL(endpoint.url);
		url.searchParams.set("token", endpoint.token);
		socket = new WebSocket(url);
		socket.addEventListener("error", () => result.resolve(undefined));
		socket.addEventListener("close", () => result.resolve(undefined));
		socket.addEventListener("message", event => {
			try {
				const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
				if (frame.type === "hello" && !sent) {
					if (!Array.isArray(frame.capabilities) || !frame.capabilities.includes("parent_capability_verify_v1")) {
						result.reject(new ParentCapabilityUnsupportedError());
						return;
					}
					// An older parent cannot distinguish an unrestricted session from an omitted policy.
					if (input.contextRequired === true && !frame.capabilities.includes(INHERITED_PROJECT_PLUGIN_POLICY)) {
						result.reject(new UnsupportedProjectPluginPolicyError("parent host"));
						return;
					}
					sent = true;
					socket?.send(
						JSON.stringify({
							type: "hello",
							protocolVersion: 3,
							capabilities: [
								INHERITED_CONTEXT_INSTALL_V1,
								INHERITED_CONTEXT_INSTALL_V2,
								INHERITED_PROJECT_PLUGIN_POLICY,
							],
						}),
					);
					socket?.send(JSON.stringify({ type: "parent_capability_verify", id: input.nonce, ...input }));
				} else if (sent && frame.type === "parent_capability_verify_result") {
					if (
						input.contextRequired === true &&
						frame.id === input.nonce &&
						frame.ok === false &&
						frame.error === "unsupported_project_plugin_policy"
					) {
						result.reject(new UnsupportedProjectPluginPolicyError("broker"));
						return;
					}
					result.resolve(
						frame.id === input.nonce &&
							frame.ok === true &&
							frame.nonce === input.nonce &&
							frame.epoch === input.epoch &&
							(input.contextRequired !== true || isInheritedContext(frame.context))
							? {
									ok: true,
									nonce: input.nonce,
									epoch: input.epoch,
									...(isInheritedContext(frame.context) ? { context: frame.context } : {}),
								}
							: undefined,
					);
				}
			} catch {
				result.resolve(undefined);
			}
		});
		return await result.promise;
	} catch (error) {
		if (error instanceof ParentCapabilityUnsupportedError || error instanceof UnsupportedProjectPluginPolicyError)
			throw error;
		return undefined;
	} finally {
		clearTimeout(timer);
		try {
			socket?.close();
		} catch {
			// No credential-bearing transport error is exposed.
		}
	}
}

/** Verify a private parent grant against one exact live host, without granting master authority. */
export async function verifyParentCapability(
	index: SessionIndex,
	input: { ownerSessionId: string; epoch: string; capability: string; cwd: string; contextRequired?: boolean },
): Promise<VerifiedParentHost | undefined> {
	if (!OPAQUE.test(input.epoch) || input.capability.length !== 43 || !path.isAbsolute(input.cwd)) return undefined;
	try {
		await index.refresh();
		const rows = index.listSessionIdentities().filter(row => eligible(row, input.ownerSessionId));
		if (rows.length !== 1) return undefined;
		const pinned = rows[0]!;
		const endpoint = await readEndpoint(pinned);
		if (!endpoint) return undefined;
		await index.refresh();
		const current = index.listSessionIdentities().filter(row => eligible(row, input.ownerSessionId));
		if (current.length !== 1 || !sameHost(pinned, current[0]!)) return undefined;
		const allowed = await challengeHost(endpoint, { ...input, nonce: randomBytes(32).toString("base64url") });
		await index.refresh();
		const after = index.listSessionIdentities().filter(row => eligible(row, input.ownerSessionId));
		if (!allowed || after.length !== 1 || !sameHost(pinned, after[0]!)) return undefined;
		return {
			ownerSessionId: pinned.sessionId,
			ownerKind: "parent",
			ownerEndpointGeneration: pinned.endpointGeneration,
			ownerPid: pinned.pid,
			ownerIncarnation: (pinned.hostIncarnation ?? pinned.processIncarnation)!,
			ownerCwd: pinned.locator.cwd,
			ownerStateRoot: pinned.locator.stateRoot,
			...(allowed.context ? { context: allowed.context } : {}),
		};
	} catch (error) {
		if (error instanceof ParentCapabilityUnsupportedError || error instanceof UnsupportedProjectPluginPolicyError)
			throw error;
		return undefined;
	}
}
