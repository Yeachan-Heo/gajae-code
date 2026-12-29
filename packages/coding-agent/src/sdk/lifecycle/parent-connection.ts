import { isRecord } from "@gajae-code/utils";
import { ensureBroker } from "../broker/ensure";
import type { ParentCapabilityGrant } from "../broker/parent-capability";
import { SdkClient, SdkClientError, SdkPreparedDispatchError } from "../client/client";
import { readSdkBrokerDiscovery } from "../client/discovery";

export interface SubsessionParentConnection {
	connect(): Promise<void>;
	assertCurrent(): void;
	close(): Promise<void>;
	relations?(): Promise<unknown>;
}

export interface ParentSpawnInput {
	task: string;
	cwd: string;
	worktree?: boolean | { name?: string };
	label?: string;
	toolCallId?: string;
}

/** One authenticated socket per parent service. Loss is terminal, never a reconnect/adoption. */
export class PersistentParentBrokerConnection implements SubsessionParentConnection {
	readonly #agentDir: string;
	readonly #ownerSessionId: string;
	readonly #cwd: string;
	readonly #grant: ParentCapabilityGrant;
	readonly #onLost?: () => void;
	#client: SdkClient | undefined;
	#opening: Promise<void> | undefined;
	#closed = false;
	#enrolled = false;

	constructor(
		agentDir: string,
		ownerSessionId: string,
		cwd: string,
		grant: ParentCapabilityGrant,
		onLost?: () => void,
	) {
		this.#agentDir = agentDir;
		this.#ownerSessionId = ownerSessionId;
		this.#cwd = cwd;
		this.#grant = grant;
		this.#onLost = onLost;
	}

	connect(): Promise<void> {
		if (this.#closed) return Promise.reject(new Error("Parent connection has been revoked."));
		this.#opening ??= this.#open();
		return this.#opening;
	}

	async #open(): Promise<void> {
		let stage: "ensure" | "discovery" | "socket" | "request" | "broker-rejection" | "confirmation" = "ensure";
		try {
			await ensureBroker({ agentDir: this.#agentDir });
			stage = "discovery";
			const discovery = await readSdkBrokerDiscovery(this.#agentDir);
			if (!discovery || this.#closed) throw new Error("Parent broker is unavailable.");
			stage = "socket";
			const client = new SdkClient(discovery.url, discovery.token, { reconnectAttempts: 0 });
			this.#client = client;
			client.onDisconnect(() => {
				const lost = this.#enrolled;
				this.#closed = true;
				this.#enrolled = false;
				this.#grant.revoke();
				if (lost) this.#onLost?.();
			});
			await client.connect();
			if (this.#closed) throw new Error("Parent connection has been revoked.");
			stage = "request";
			const reply = await client.global(
				"subsession.enroll",
				{
					ownerSessionId: this.#ownerSessionId,
					epoch: this.#grant.epoch,
					capability: this.#grant.capability,
					cwd: this.#cwd,
				},
				{ connectedOnly: true },
			);
			stage = isRecord(reply) && reply.ok === false ? "broker-rejection" : "confirmation";
			if (this.#closed) throw new Error("Parent connection has been revoked.");
			if (!isRecord(reply) || reply.ok !== true || !isRecord(reply.result) || reply.result.enrolled !== true) {
				throw new Error("Parent broker did not confirm enrollment.");
			}
			this.#enrolled = true;
		} catch (error) {
			// A dropped socket after send is not evidence that the broker rejected enrollment.
			if (stage === "request" && error instanceof SdkClientError) {
				stage = error.transport || error.code === "uncertain_after_send" ? "socket" : "broker-rejection";
			}
			this.#closed = true;
			this.#grant.revoke();
			await this.#client?.close().catch(() => undefined);
			throw new Error(`Parent broker connection enrollment failed (${stage}).`);
		}
	}

	assertCurrent(): void {
		if (!this.#enrolled || this.#closed) throw new Error("Parent connection has been revoked.");
	}

	/** Uses the enrolled socket; never opens an ambient, short-lived lifecycle connection. */
	async spawn(
		input: ParentSpawnInput,
		idempotencyKey: string,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<unknown> {
		const preDispatchAbort = (): SdkPreparedDispatchError =>
			new SdkPreparedDispatchError(new SdkClientError("aborted", "Parent spawn was aborted before dispatch."));
		if (signal?.aborted) throw preDispatchAbort();
		try {
			await this.connect();
			this.assertCurrent();
		} catch (error) {
			if (error instanceof SdkPreparedDispatchError) throw error;
			const cause =
				error instanceof SdkClientError
					? error
					: new SdkClientError(
							"unavailable",
							error instanceof Error ? error.message : "Parent connection is unavailable.",
							error,
						);
			throw new SdkPreparedDispatchError(cause);
		}
		if (signal?.aborted) throw preDispatchAbort();
		const payload: Record<string, unknown> = {
			task: input.task,
			cwd: input.cwd,
			...(input.worktree === undefined ? {} : { worktree: input.worktree }),
			...(input.label === undefined ? {} : { label: input.label }),
			...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
		};
		return await this.#client!.global("subsession.spawn", payload, {
			idempotencyKey,
			timeoutMs,
			connectedOnly: true,
			...(signal
				? {
						beforeDispatch: () => {
							if (signal.aborted) throw preDispatchAbort();
						},
					}
				: {}),
		});
	}

	async relations(): Promise<unknown> {
		this.assertCurrent();
		return await this.#client!.global("subsession.relations", {}, { connectedOnly: true });
	}

	/** Reconciles a durable parent spawn request after post-send uncertainty. */
	async reconcileSpawn(input: { cwd: string }, idempotencyKey: string, timeoutMs: number): Promise<unknown> {
		await this.connect();
		this.assertCurrent();
		return await this.#client!.global("subsession.spawn.reconcile", input, {
			idempotencyKey,
			timeoutMs,
			connectedOnly: true,
		});
	}

	async abortSeed(input: { sessionId: string; commandId: string; turnId: string }): Promise<unknown> {
		this.assertCurrent();
		return await this.#client!.global("subsession.seed.abort", input, { connectedOnly: true });
	}

	async closeChild(sessionId: string): Promise<unknown> {
		this.assertCurrent();
		return await this.#client!.global("subsession.close", { sessionId }, { connectedOnly: true });
	}

	async childAuthority(sessionId: string): Promise<unknown> {
		this.assertCurrent();
		return await this.#client!.global("subsession.child", { sessionId }, { connectedOnly: true });
	}

	async prepareTurn(sessionId: string, requestKey: string): Promise<unknown> {
		this.assertCurrent();
		return await this.#client!.global(
			"subsession.turn.prepare",
			{ sessionId },
			{ idempotencyKey: requestKey, connectedOnly: true },
		);
	}

	async abortTurn(input: {
		sessionId: string;
		clientRef: string;
		commandId: string;
		turnId: string;
	}): Promise<unknown> {
		this.assertCurrent();
		return await this.#client!.global("subsession.turn.abort", input, { connectedOnly: true });
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#enrolled = false;
		this.#grant.revoke();
		await this.#client?.close();
		await this.#opening?.catch(() => undefined);
	}
}
