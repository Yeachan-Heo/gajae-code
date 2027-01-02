/**
 * Remote daemon transport: a single guarded link to one DesktopHost.
 *
 * The wire is line-delimited JSON. On connect the server sends a hello line;
 * every subsequent client line is a desktop request and every server line is a
 * plain DesktopFrame. Requests accepted in one daemon epoch stay remembered so
 * a reconnect or duplicate line can never execute them twice.
 */
import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import type * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { VERSION } from "@gajae-code/utils";
import { createFrameWriter, createWritableFrameSink, type FrameWriter } from "../frame-writer";
import { DESKTOP_GATE_PRESENTATION_LIMITS } from "../gate-presentation";
import type { DesktopGatePresentation, DesktopGatePresentationEvent } from "../gate-presentation-protocol";
import type { DesktopFrame, DesktopRequest } from "../protocol";
import { MAX_FRAME_BYTES, PROTOCOL_VERSION, parseRequest } from "../protocol";
import type { ProtocolHost } from "../transport";

export const REMOTE_PROTOCOL_VERSION = PROTOCOL_VERSION;
const DEFAULT_IDLE_SHUTDOWN_MS = 10 * 60_000;
const DEFAULT_GATE_RETIREMENT_TIMEOUT_MS = DESKTOP_GATE_PRESENTATION_LIMITS.retirementTimeoutMs;

export interface RemoteHelloFrame {
	type: "hello";
	protocol: 1;
	epoch: string;
	version: string;
	home: string;
}

export interface RemoteFoldersResult {
	path: string;
	/** Null at a filesystem root so the caller never offers a parent that cannot change folders. */
	parent: string | null;
	/** Absolute paths of the current folder's direct subfolders, sorted. */
	folders: string[];
}

export interface RemoteServerOptions {
	/** Creates the single DesktopHost whose emitted frames this server routes. */
	hostFactory: (emit: (frame: DesktopFrame) => void) => ProtocolHost;
	epoch?: string;
	version?: string;
	home?: string;
	now?: () => number;
	/** Per-link queued outbound frame bytes before the link is dropped as unreadable. */
	maxLinkBacklogBytes?: number;
	/** Host gate retirement deadline used to exclude expired retire replay entries. */
	gateRetirementTimeoutMs?: number;
	/** Idle time after last activity before onIdleShutdown; zero disables the timer. */
	idleShutdownMs?: number;
	onIdleShutdown?: () => void;
}

interface PresentedGateRecord {
	kind: "presented";
	sessionId: string;
	presentation: DesktopGatePresentation;
}

interface RetiringGateRecord {
	kind: "retiring";
	sessionId: string;
	presentationId: string;
	nonce: string;
	expiresAt: number;
}

type GateReplayRecord = PresentedGateRecord | RetiringGateRecord;

interface InFlightRequest {
	link: RemoteLink;
	method: DesktopRequest["method"];
	presentationId?: string;
	nonce?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function isBusySession(session: Record<string, unknown>): boolean {
	return session.status === "running" || session.status === "waiting" || session.operatorRunning === true;
}

class RemoteFoldersError extends Error {}

async function readRemoteFolders(rawPath: string | undefined, home: string): Promise<RemoteFoldersResult> {
	const requested = rawPath?.trim();
	let target: string;
	if (!requested || requested === "~") target = home;
	else if (requested.startsWith("~/")) target = path.join(home, requested.slice(2));
	else target = path.resolve(home, requested);
	target = path.resolve(target);
	try {
		const entries = await fs.readdir(target, { withFileTypes: true });
		const folders = entries
			.filter(entry => entry.isDirectory())
			.map(entry => path.join(target, entry.name))
			.sort();
		const parentPath = path.dirname(target);
		return { path: target, parent: parentPath === target ? null : parentPath, folders };
	} catch {
		throw new RemoteFoldersError("Unable to read remote folder");
	}
}

class RemoteLink {
	readonly socket: net.Socket;
	readonly decoder = new TextDecoder("utf-8", { fatal: true });
	buffer = "";
	#alive = true;
	readonly #writer: FrameWriter;
	readonly #onFailure: (link: RemoteLink) => void;

	constructor(socket: net.Socket, maxBacklogBytes: number | undefined, onFailure: (link: RemoteLink) => void) {
		this.socket = socket;
		this.#onFailure = onFailure;
		this.#writer = createFrameWriter({
			write: createWritableFrameSink(socket),
			...(maxBacklogBytes === undefined ? {} : { maxBacklogBytes }),
			onError: () => this.#fail(),
		});
	}

	get alive(): boolean {
		return this.#alive;
	}

	#fail(): void {
		if (!this.#alive) return;
		this.#alive = false;
		this.#onFailure(this);
	}

	writeHello(line: string): void {
		if (!this.#alive || this.socket.destroyed) return;
		this.socket.write(line, error => {
			if (error) this.#fail();
		});
	}

	writeFrame(frame: DesktopFrame): void {
		if (!this.#alive || this.#writer.failed) return;
		this.#writer.write(frame);
	}

	flush(): Promise<void> {
		return this.#writer.flush();
	}

	close(): void {
		this.#alive = false;
		if (!this.socket.destroyed) this.socket.destroy();
	}
}

export class RemoteServer {
	readonly #host: ProtocolHost;
	readonly #epoch: string;
	readonly #version: string;
	readonly #home: string;
	readonly #now: () => number;
	readonly #maxLinkBacklogBytes: number | undefined;
	readonly #gateRetirementTimeoutMs: number;
	readonly #idleShutdownMs: number;
	readonly #onIdleShutdown: (() => void) | undefined;
	// One temporary B-tree per daemon epoch. Spill beyond the page cache instead
	// of expiring replay protection or locking out the entire live workspace.
	readonly #accepted = new Database(":memory:");
	readonly #inFlight = new Map<string, InFlightRequest>();
	readonly #gates = new Map<string, GateReplayRecord>();
	#busySessions = new Set<string>();
	#current: RemoteLink | undefined;
	#pendingLocal = 0;
	#lastActivityAt: number;
	#idleTimer: Timer | undefined;
	#closed = false;
	#closing: Promise<void> | undefined;

	constructor(options: RemoteServerOptions) {
		this.#epoch = options.epoch ?? crypto.randomUUID();
		this.#version = options.version ?? VERSION;
		this.#home = options.home ?? os.homedir();
		this.#now = options.now ?? Date.now;
		this.#accepted.exec(`PRAGMA temp_store=FILE;
			CREATE TEMP TABLE accepted(id BLOB PRIMARY KEY) WITHOUT ROWID;
			PRAGMA temp.cache_size=-2048;`);
		this.#maxLinkBacklogBytes = options.maxLinkBacklogBytes;
		this.#gateRetirementTimeoutMs = options.gateRetirementTimeoutMs ?? DEFAULT_GATE_RETIREMENT_TIMEOUT_MS;
		this.#idleShutdownMs = options.idleShutdownMs ?? DEFAULT_IDLE_SHUTDOWN_MS;
		this.#onIdleShutdown = options.onIdleShutdown;
		this.#lastActivityAt = this.#now();
		this.#host = options.hostFactory(frame => this.#handleHostFrame(frame));
		this.#scheduleIdle();
	}

	get epoch(): string {
		return this.#epoch;
	}

	/** True only while there is no link and no work whose loss an idle exit could cut off. */
	get idleSafe(): boolean {
		this.#pruneExpiredGates(this.#now());
		return !this.#closed && this.#isIdleState();
	}

	/** Accept one connection as the sole active link, immediately retiring the previous one. */
	accept(socket: net.Socket): void {
		if (this.#closed) {
			socket.destroy();
			return;
		}
		const previous = this.#current;
		const link = new RemoteLink(socket, this.#maxLinkBacklogBytes, failed => this.#dropLink(failed));
		this.#current = link;
		socket.on("error", () => this.#dropLink(link));
		socket.on("close", () => this.#dropLink(link));
		socket.on("data", chunk => this.#onLinkData(link, typeof chunk === "string" ? Buffer.from(chunk) : chunk));
		if (previous) {
			// Two SSH aliases can resolve to the same daemon. Report displacement
			// before EOF so the old client won't reconnect and evict its successor.
			previous.writeFrame({ type: "fatal", error: "connection_replaced" });
			const deadline = setTimeout(() => previous.close(), 1000);
			void previous.flush().finally(() => {
				clearTimeout(deadline);
				previous.close();
			});
		}
		this.#touchActivity();
		const hello: RemoteHelloFrame = {
			type: "hello",
			protocol: REMOTE_PROTOCOL_VERSION,
			epoch: this.#epoch,
			version: this.#version,
			home: this.#home,
		};
		link.writeHello(`${JSON.stringify(hello)}\n`);
		this.#scheduleIdle();
	}

	close(): Promise<void> {
		if (this.#closing) return this.#closing;
		this.#closed = true;
		this.#clearIdleTimer();
		const current = this.#current;
		this.#current = undefined;
		current?.close();
		this.#closing = (async () => {
			try {
				await this.#host.close();
			} finally {
				this.#accepted.close();
				this.#inFlight.clear();
				this.#gates.clear();
				this.#busySessions.clear();
			}
		})();
		return this.#closing;
	}

	#touchActivity(): void {
		this.#lastActivityAt = this.#now();
	}

	#dropLink(link: RemoteLink): void {
		const wasCurrent = this.#current === link;
		if (wasCurrent) {
			this.#current = undefined;
			this.#touchActivity();
		}
		link.close();
		if (wasCurrent) this.#scheduleIdle();
	}

	#fatalLink(link: RemoteLink, error: string): void {
		if (!link.alive) return;
		if (this.#current === link) {
			this.#current = undefined;
			this.#touchActivity();
			this.#scheduleIdle();
		}
		link.writeFrame({ type: "fatal", error });
		void link.flush().then(
			() => link.close(),
			() => link.close(),
		);
	}

	#deliver(link: RemoteLink | undefined, frame: DesktopFrame): void {
		if (!link?.alive || link !== this.#current) return;
		link.writeFrame(frame);
	}

	#onLinkData(link: RemoteLink, chunk: Buffer): void {
		if (this.#closed || !link.alive || link !== this.#current) return;
		this.#touchActivity();
		try {
			link.buffer += link.decoder.decode(chunk, { stream: true });
		} catch {
			this.#fatalLink(link, "Invalid protocol request");
			return;
		}
		while (link.alive && link === this.#current) {
			const newline = link.buffer.indexOf("\n");
			if (newline < 0) break;
			const line = link.buffer.slice(0, newline);
			link.buffer = link.buffer.slice(newline + 1);
			this.#dispatchLine(link, line);
		}
		if (link.alive && link === this.#current && Buffer.byteLength(link.buffer) > MAX_FRAME_BYTES) {
			this.#fatalLink(link, "Invalid protocol request");
		}
	}

	#dispatchLine(link: RemoteLink, line: string): void {
		if (!line.trim()) return;
		if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
			this.#fatalLink(link, "Invalid protocol request");
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			this.#fatalLink(link, "Invalid protocol request");
			return;
		}
		if (!isRecord(parsed)) {
			this.#fatalLink(link, "Invalid protocol request");
			return;
		}
		const method = parsed.method;
		if (method === "remote.folders") {
			if (!isRequestId(parsed.id) || !isRecord(parsed.params)) {
				this.#fatalLink(link, "Invalid protocol request");
				return;
			}
			const id = parsed.id;
			const params = parsed.params;
			if (params.path !== undefined && typeof params.path !== "string") {
				this.#deliver(link, {
					type: "response",
					id,
					ok: false,
					error: "Invalid remote folder path",
				});
				return;
			}
			if (!this.#acceptRequestId(link, id)) return;
			this.#startFolders(link, id, params.path);
			return;
		}
		if (method === "remote") {
			if (!isRequestId(parsed.id) || !isRecord(parsed.params)) {
				this.#fatalLink(link, "Invalid protocol request");
				return;
			}
			this.#deliver(link, {
				type: "response",
				id: parsed.id,
				ok: false,
				error: "Remote control method is not available",
			});
			return;
		}
		let request: DesktopRequest;
		try {
			request = parseRequest(line);
		} catch {
			this.#fatalLink(link, "Invalid protocol request");
			return;
		}
		if (request.method === "shutdown") {
			this.#deliver(link, {
				type: "response",
				id: request.id,
				ok: false,
				error: "Shutdown is not available over a remote connection",
			});
			return;
		}
		if (!this.#acceptRequestId(link, request.id)) return;
		this.#dispatchHostRequest(link, request);
	}

	#acceptRequestId(link: RemoteLink, id: string): boolean {
		try {
			const insert = this.#accepted.query("INSERT INTO accepted VALUES (?) ON CONFLICT DO NOTHING");
			if (insert.run(Buffer.from(id, "utf16le")).changes === 1) return true;
		} catch {
			this.#deliver(link, {
				type: "response",
				id,
				ok: false,
				error: "Request ledger unavailable",
				deliveryDisposition: "refused",
			});
			return false;
		}

		this.#deliver(link, {
			type: "response",
			id,
			ok: false,
			error: "Request ID already accepted",
		});
		return false;
	}

	#dispatchHostRequest(link: RemoteLink, request: DesktopRequest): void {
		const { params } = request;
		const owner: InFlightRequest = {
			link,
			method: request.method,
			...(typeof params.presentationId === "string" ? { presentationId: params.presentationId } : {}),
			...(typeof params.nonce === "string" ? { nonce: params.nonce } : {}),
		};
		this.#inFlight.set(request.id, owner);
		let task: Promise<void>;
		try {
			task = this.#host.handle(request);
		} catch {
			this.#finishHostFailure(request.id);
			return;
		}
		void task.catch(() => this.#finishHostFailure(request.id));
	}

	#finishHostFailure(id: string): void {
		const owner = this.#inFlight.get(id);
		if (!owner) return;
		this.#inFlight.delete(id);
		this.#applyFailedResponse(owner);
		this.#deliver(owner.link, {
			type: "response",
			id,
			ok: false,
			error: "Host request failed",
			deliveryDisposition: "unknown",
		});
		this.#touchActivity();
		this.#scheduleIdle();
	}

	#startFolders(link: RemoteLink, id: string, rawPath: string | undefined): void {
		this.#pendingLocal += 1;
		void readRemoteFolders(rawPath, this.#home).then(
			result => {
				this.#pendingLocal -= 1;
				this.#touchActivity();
				this.#deliver(link, { type: "response", id, ok: true, result });
				this.#scheduleIdle();
			},
			error => {
				this.#pendingLocal -= 1;
				this.#touchActivity();
				this.#deliver(link, {
					type: "response",
					id,
					ok: false,
					error: error instanceof RemoteFoldersError ? error.message : "Unable to read remote folder",
				});
				this.#scheduleIdle();
			},
		);
	}

	#handleHostFrame(frame: DesktopFrame): void {
		if (this.#closed) return;
		this.#touchActivity();
		if (frame.type === "gate") this.#recordGate(frame.sessionId, frame.event);
		if (frame.type === "snapshot") this.#applySessionList(frame.snapshot.sessions);
		else if (frame.type === "session") this.#applySession(frame.session);
		if (frame.type === "response") {
			const owner = this.#inFlight.get(frame.id);
			if (!owner) {
				this.#scheduleIdle();
				return;
			}
			this.#inFlight.delete(frame.id);
			if (frame.ok) this.#applySuccessfulResponse(owner);
			else this.#applyFailedResponse(owner);
			if (owner.method === "bootstrap" && frame.ok) this.#applyBootstrapSnapshot(frame.result);
			this.#deliver(owner.link, frame);
			if (owner.method === "bootstrap" && frame.ok && owner.link.alive && owner.link === this.#current) {
				this.#replayGates(owner.link);
			}
			this.#scheduleIdle();
			return;
		}
		this.#deliver(this.#current, frame);
		this.#scheduleIdle();
	}

	#recordGate(sessionId: string, event: DesktopGatePresentationEvent): void {
		if (event.type === "presented") {
			const id = event.presentation.id;
			this.#gates.set(id, { kind: "presented", sessionId, presentation: event.presentation });
			return;
		}
		const existing = this.#gates.get(event.presentationId);
		this.#gates.set(event.presentationId, {
			kind: "retiring",
			sessionId: existing?.sessionId ?? sessionId,
			presentationId: event.presentationId,
			nonce: event.nonce,
			expiresAt: this.#now() + this.#gateRetirementTimeoutMs,
		});
	}

	#applySuccessfulResponse(owner: InFlightRequest): void {
		const id = owner.presentationId;
		if (!id) return;
		if (owner.method === "gate.retired" || owner.method === "gate.answer" || owner.method === "gate.withdraw") {
			const record = this.#gates.get(id);
			if (owner.method === "gate.retired" && record?.kind === "retiring" && record.nonce !== owner.nonce) return;
			this.#gates.delete(id);
		}
	}

	#applyFailedResponse(owner: InFlightRequest): void {
		const id = owner.presentationId;
		if (owner.method !== "gate.retired" || !id) return;
		const record = this.#gates.get(id);
		if (record?.kind === "retiring" && record.nonce === owner.nonce) this.#gates.delete(id);
	}

	#replayGates(link: RemoteLink): void {
		const now = this.#now();
		for (const [id, record] of [...this.#gates.entries()]) {
			if (record.kind === "retiring" && now >= record.expiresAt) {
				this.#gates.delete(id);
				continue;
			}
			if (!link.alive || link !== this.#current) return;
			if (record.kind === "presented") {
				link.writeFrame({
					type: "gate",
					sessionId: record.sessionId,
					event: { type: "presented", presentation: record.presentation },
				});
			} else {
				link.writeFrame({
					type: "gate",
					sessionId: record.sessionId,
					event: { type: "retire", presentationId: record.presentationId, nonce: record.nonce },
				});
			}
		}
	}

	#applySessionList(sessions: readonly unknown[]): void {
		const next = new Set<string>();
		for (const session of sessions) {
			if (!isRecord(session) || typeof session.id !== "string") continue;
			if (isBusySession(session)) next.add(session.id);
		}
		this.#busySessions = next;
	}

	#applySession(session: unknown): void {
		if (!isRecord(session) || typeof session.id !== "string") return;
		if (isBusySession(session)) this.#busySessions.add(session.id);
		else this.#busySessions.delete(session.id);
	}

	#applyBootstrapSnapshot(result: unknown): void {
		if (!isRecord(result) || !Array.isArray(result.sessions)) return;
		this.#applySessionList(result.sessions);
	}

	#pruneExpiredGates(now: number): void {
		for (const [id, record] of this.#gates) {
			if (record.kind === "retiring" && now >= record.expiresAt) this.#gates.delete(id);
		}
	}

	#earliestGateExpiry(): number | undefined {
		let earliest: number | undefined;
		for (const record of this.#gates.values()) {
			if (record.kind !== "retiring") continue;
			if (earliest === undefined || record.expiresAt < earliest) earliest = record.expiresAt;
		}
		return earliest;
	}

	#hasPresentedGate(): boolean {
		for (const record of this.#gates.values()) if (record.kind === "presented") return true;
		return false;
	}

	#hasRetiringGate(): boolean {
		for (const record of this.#gates.values()) if (record.kind === "retiring") return true;
		return false;
	}

	#isIdleState(): boolean {
		return (
			!this.#current &&
			this.#inFlight.size === 0 &&
			this.#pendingLocal === 0 &&
			this.#busySessions.size === 0 &&
			this.#gates.size === 0
		);
	}

	#clearIdleTimer(): void {
		if (this.#idleTimer === undefined) return;
		clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
	}

	#scheduleIdle(): void {
		this.#clearIdleTimer();
		if (this.#closed || !this.#onIdleShutdown || this.#idleShutdownMs <= 0) return;
		const now = this.#now();
		this.#pruneExpiredGates(now);
		if (this.#current) return;
		if (this.#inFlight.size > 0 || this.#pendingLocal > 0 || this.#busySessions.size > 0) return;
		if (this.#hasPresentedGate()) return;
		if (this.#hasRetiringGate()) {
			const expiry = this.#earliestGateExpiry();
			if (expiry === undefined) return;
			this.#idleTimer = setTimeout(
				() => {
					this.#idleTimer = undefined;
					this.#scheduleIdle();
				},
				Math.max(0, expiry - now),
			);
			return;
		}
		const delay = Math.max(0, this.#lastActivityAt + this.#idleShutdownMs - now);
		this.#idleTimer = setTimeout(() => {
			this.#idleTimer = undefined;
			this.#checkIdleShutdown();
		}, delay);
	}

	#checkIdleShutdown(): void {
		if (this.#closed || this.#current) return;
		const now = this.#now();
		this.#pruneExpiredGates(now);
		if (!this.#isIdleState()) {
			this.#scheduleIdle();
			return;
		}
		if (now - this.#lastActivityAt < this.#idleShutdownMs) {
			this.#scheduleIdle();
			return;
		}
		this.#clearIdleTimer();
		this.#onIdleShutdown?.();
	}
}
