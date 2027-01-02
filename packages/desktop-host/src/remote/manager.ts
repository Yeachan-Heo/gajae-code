import * as path from "node:path";
import type { Duplex } from "node:stream";
import { writeDesktopState } from "../durable-state";
import { type DesktopFrame, type DesktopRequest, MAX_FRAME_BYTES, parseRequest, type RemoteStatus } from "../protocol";
import { connectSSH, sshAliases, validateTarget } from "./ssh";

interface Preferences {
	target: string;
	autoReconnect: boolean;
	resume: boolean;
	uncertain: Array<{ target: string; id: string; method: string }>;
}

type Reply = Extract<DesktopFrame, { type: "response" }>;
const queries = new Set([
	"remote.folders",
	"bootstrap",
	"app.focus",
	"settings.get",
	"models.list",
	"auth.state",
	"auth.providers",
	"auth.keyProviders",
	"auth.accounts.list",
	"provider.presets.list",
	"provider.endpoint.get",
	"command.list",
	"composer.complete",
	"history.get",
	"message.copyText",
	"message.body",
	"activity.get",
	"activity.detail",
	"preferences.get",
	"operator.get",
	"btw.get",
	"mcp.get",
	"session.info",
	"session.pullRequest",
	"diff.get",
	"tools.list",
	"tool.detail",
]);
const events = new Set([
	"snapshot",
	"session",
	"delivery",
	"task-completed",
	"auth",
	"activity",
	"gate",
	"operator",
	"btw",
]);
const offline = "Remote connection unavailable";

/** Owns only the Mac end of a connection. A dropped SSH stream never sends shutdown. */
export class RemoteManager {
	#prefs: Preferences = { target: "", autoReconnect: true, resume: false, uncertain: [] };
	#state: RemoteStatus = {
		target: "",
		generation: "",
		status: "offline",
		aliases: [],
		autoReconnect: true,
		unknown: [],
	};
	#pending = new Map<string, (reply: Reply) => void>();
	#stream?: Duplex;
	#attempt?: AbortController;
	#intent = 0;
	#preparing = new Set<Preferences["uncertain"][number]>();
	#retry?: Timer;
	#failures = 0;
	#init?: Promise<void>;
	#saving = Promise.resolve();
	#closed = false;

	constructor(
		readonly directory: string,
		readonly emit: (frame: DesktopFrame) => void,
		readonly dial = connectSSH,
		readonly profile?: { target: string },
	) {}

	#publish(): RemoteStatus {
		const { target, autoReconnect, uncertain } = this.#prefs;
		this.#state = {
			...this.#state,
			target,
			autoReconnect,
			unknown: uncertain
				.filter(item => item.target === target && !this.#preparing.has(item) && !this.#pending.has(item.id))
				.map(({ id, method }) => ({ id, method })),
		};
		this.emit({ type: "remote-status", state: this.#state });
		return this.#state;
	}

	async #load(): Promise<void> {
		const file = Bun.file(path.join(this.directory, "connections.json"));
		if (await file.exists()) {
			const prefs: Preferences = await file.json();
			if (
				!Array.isArray(prefs.uncertain) ||
				typeof prefs.resume !== "boolean" ||
				typeof prefs.autoReconnect !== "boolean"
			)
				throw new Error("Invalid connection preferences");
			if (prefs.target) validateTarget(prefs.target);
			if (this.profile && prefs.target !== this.profile.target)
				throw new Error("SSH profile does not match its directory");
			this.#prefs = prefs;
		}
		if (!this.profile) this.#state.aliases = await sshAliases().catch(() => []);
		if (!this.#closed && this.#prefs.target && this.#prefs.autoReconnect && this.#prefs.resume) void this.#connect();
	}

	#save(): Promise<void> {
		const bytes = JSON.stringify(this.#prefs);
		const saved = this.#saving.then(() => writeDesktopState(this.directory, "connections", bytes));
		this.#saving = saved.catch(() => {});
		return saved;
	}

	#detach(): void {
		clearTimeout(this.#retry);
		const attempt = this.#attempt;
		this.#attempt = undefined;
		attempt?.abort();
		this.#stream?.destroy();
		this.#stream = undefined;
		for (const [id, settle] of this.#pending)
			settle({ type: "response", id, ok: false, error: offline, deliveryDisposition: "unknown" });
		this.#pending.clear();
	}

	async #connect(): Promise<RemoteStatus> {
		this.#detach();
		const target = this.#prefs.target;
		const attempt = new AbortController();
		this.#attempt = attempt;
		const generation = crypto.randomUUID();
		const ready = Promise.withResolvers<RemoteStatus>();
		this.#state = { ...this.#state, status: "connecting", error: undefined, home: undefined, version: undefined };
		this.#publish();
		const timeout = setTimeout(() => fail("SSH connection timed out", true), 120000);
		attempt.signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timeout);
				ready.resolve(this.#state);
			},
			{ once: true },
		);
		const fail = (message: string, retry = false) => {
			if (this.#attempt !== attempt) return;
			this.#state = { ...this.#state, status: "error", error: message };
			this.#detach();
			this.#publish();
			if (retry && this.#prefs.autoReconnect && !this.#closed) {
				const delay = Math.min(60000, 1000 * 2 ** this.#failures++);
				this.#retry = setTimeout(() => void this.#connect(), delay + Math.random() * 500);
			}
		};
		void this.dial(target, attempt.signal)
			.then(stream => {
				if (this.#attempt !== attempt) {
					stream.destroy();
					return;
				}
				this.#stream = stream;
				let buffer = "";
				stream.setEncoding("utf8");
				stream.on("error", () => fail(offline, true));
				stream.on("close", () => fail(offline, true));
				stream.on("end", () => fail(offline, true));
				stream.on("data", (chunk: string) => {
					if (this.#attempt !== attempt) return;
					buffer += chunk;
					try {
						while (true) {
							const eol = buffer.indexOf("\n");
							if (eol < 0) break;
							const line = buffer.slice(0, eol);
							buffer = buffer.slice(eol + 1);
							if (Buffer.byteLength(line) > MAX_FRAME_BYTES - 1024) throw new Error();
							const value = JSON.parse(line);
							if (this.#state.status === "connecting") {
								if (
									value.type !== "hello" ||
									value.protocol !== 1 ||
									typeof value.epoch !== "string" ||
									typeof value.version !== "string" ||
									typeof value.home !== "string"
								)
									return fail("Incompatible remote host");
								clearTimeout(timeout);
								this.#failures = 0;
								this.#state = {
									...this.#state,
									status: "connected",
									generation,
									home: value.home,
									version: value.version,
								};
								ready.resolve(this.#publish());
							} else if (value.type === "response" && typeof value.ok === "boolean")
								this.#pending.get(value.id)?.(value);
							else if (value.type === "fatal" && value.error === "connection_replaced") {
								this.#prefs.resume = false;
								void this.#save().catch(() => this.#storageWarning());
								return fail("Another connection is using this remote workspace.");
							} else if (events.has(value.type))
								this.emit({ type: "remote-frame", target, generation, frame: value });
							else return fail("Invalid remote host response");
						}
						if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) throw new Error();
					} catch {
						fail("Invalid remote host response");
					}
				});
			})
			.catch(error => {
				const detail = error instanceof Error ? error.message : "";
				if (/host key|identification has changed/i.test(detail)) fail("Check the SSH host key in Terminal");
				else if (/permission denied|authenticat/i.test(detail)) fail("SSH authentication failed");
				else if (/timed out|unreachable|refused|reset by peer|resolve hostname/i.test(detail)) fail(offline, true);
				else fail("Cannot start the remote helper. Check SSH and the Linux x64 bundle.");
			});
		return ready.promise;
	}

	async #send(
		request: DesktopRequest | { id: string; method: "remote.folders"; params: { path?: string } },
		target: unknown,
		generation: unknown,
	): Promise<Reply> {
		const { id, method } = request;
		const stream = this.#stream;
		if (
			!stream ||
			this.#state.status !== "connected" ||
			this.#state.target !== target ||
			this.#state.generation !== generation
		)
			throw new Error(offline);
		if (method === "shutdown" || method === "remote") throw new Error("Invalid remote operation");
		if (this.#pending.has(id) || this.#prefs.uncertain.some(item => item.id === id && item.target === target))
			throw new Error("Request already submitted");
		const bytes = `${JSON.stringify(request)}\n`;
		if (stream.writableLength + Buffer.byteLength(bytes) > MAX_FRAME_BYTES * 2)
			throw new Error("Remote connection is busy");
		const receipt = { target: this.#state.target, id, method };
		const writing = !queries.has(method);
		if (writing) {
			if (this.#prefs.uncertain.length >= 512) throw new Error("Resolve unconfirmed remote requests first");
			this.#preparing.add(receipt);
			this.#prefs.uncertain.push(receipt);
			try {
				await this.#save();
				if (stream !== this.#stream || stream.destroyed) throw new Error(offline);
			} catch {
				this.#prefs.uncertain = this.#prefs.uncertain.filter(item => item !== receipt);
				await this.#save().catch(() => this.#storageWarning());
				return {
					type: "response",
					id,
					ok: false,
					error: "Remote request was not sent",
					deliveryDisposition: "refused",
				};
			} finally {
				this.#preparing.delete(receipt);
			}
		}
		const result = Promise.withResolvers<Reply>();
		this.#pending.set(id, result.resolve);
		try {
			stream.write(bytes);
			const reply = await result.promise;
			if (writing && (reply.ok || reply.deliveryDisposition !== "unknown")) {
				this.#prefs.uncertain = this.#prefs.uncertain.filter(item => item !== receipt);
				// Housekeeping failure cannot turn an acknowledged write into a failed execution.
				await this.#save().catch(() => this.#storageWarning());
			}
			return reply;
		} finally {
			if (this.#pending.get(id) === result.resolve) this.#pending.delete(id);
			if (writing && this.#prefs.uncertain.includes(receipt)) this.#publish();
		}
	}

	#storageWarning(): void {
		this.#state = { ...this.#state, error: "Could not update delivery records. Recheck remote state after restart." };
		this.#publish();
	}

	async action(params: Record<string, unknown>): Promise<unknown> {
		this.#init ??= this.#load();
		await this.#init;
		if (this.#closed) throw new Error(offline);
		switch (params.action) {
			case "status":
				return this.#publish();
			case "connect": {
				if (typeof params.target !== "string") throw new Error("Invalid SSH target");
				const target = validateTarget(params.target);
				if (this.profile && target !== this.profile.target) throw new Error(offline);
				const intent = ++this.#intent;
				this.#detach();
				this.#prefs = { ...this.#prefs, target, autoReconnect: params.autoReconnect === true, resume: true };
				this.#state = {
					...this.#state,
					target,
					generation: "",
					home: undefined,
					version: undefined,
					status: "offline",
				};
				this.#publish();
				await this.#save();
				if (this.#closed || this.#intent !== intent) throw new Error(offline);
				const state = await this.#connect();
				if (this.#closed || this.#intent !== intent) throw new Error(offline);
				return state;
			}
			case "disconnect": {
				if (this.profile && (params.target !== this.#state.target || params.generation !== this.#state.generation))
					throw new Error(offline);
				this.#intent++;
				this.#detach();
				this.#prefs.resume = false;
				this.#state = { ...this.#state, status: "offline", error: undefined };
				await this.#save();
				return this.#publish();
			}
			case "acknowledge": {
				if (params.target !== this.#state.target || params.generation !== this.#state.generation)
					throw new Error(offline);
				if (!this.#pending.has(String(params.id)))
					this.#prefs.uncertain = this.#prefs.uncertain.filter(
						item => this.#preparing.has(item) || item.target !== params.target || item.id !== params.id,
					);
				await this.#save();
				return this.#publish();
			}
			case "folders": {
				const reply = await this.#send(
					{
						id: crypto.randomUUID(),
						method: "remote.folders",
						params: { path: typeof params.path === "string" ? params.path : undefined },
					},
					params.target,
					params.generation,
				);
				if (!reply.ok) throw new Error("Cannot list remote folders");
				return reply.result;
			}
			case "request":
				return this.#send(parseRequest(JSON.stringify(params.request)), params.target, params.generation);
			default:
				throw new Error("Unknown connection action");
		}
	}

	async handle({ id, params }: DesktopRequest): Promise<void> {
		try {
			this.emit({ type: "response", id, ok: true, result: await this.action(params) });
		} catch (error) {
			this.emit({ type: "response", id, ok: false, error: error instanceof Error ? error.message : offline });
		}
	}
	async close(): Promise<void> {
		this.#closed = true;
		this.#detach();
		await this.#saving;
	}
}
