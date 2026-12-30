import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	DESKTOP_ATTACHMENT_MAX_COUNT,
	DESKTOP_MEDIA_MAX_BYTES,
	desktopAttachmentBase64Bytes,
	desktopMediaKind,
	validateDesktopAttachmentName,
} from "./attachment-protocol";

export const DESKTOP_MEDIA_CHUNK_BYTES = 512 * 1024;
const fields = new Set([
	"sessionId",
	"sessionGeneration",
	"writerId",
	"kind",
	"name",
	"size",
	"offset",
	"data",
	"uploadId",
]);

interface Upload {
	owner: string;
	sessionId: string;
	generation: number;
	kind: "video" | "audio";
	name: string;
	size: number;
	offset: number;
	expires: number;
	file: string;
	handle: fs.FileHandle;
}

/** Only this Host knows pending capabilities. A restarted host never adopts another writer's files. */
export class DesktopMediaStore {
	readonly #root: string;
	readonly #pending = new Map<string, Upload>();
	readonly #now: () => number;
	readonly #ttl: number;
	readonly #timer?: NodeJS.Timeout;
	#tail = Promise.resolve();
	#closed = false;

	constructor(dataDir: string, options: { now?: () => number; pendingTtlMs?: number; sweepIntervalMs?: number } = {}) {
		this.#root = path.join(dataDir, "media");
		this.#now = options.now ?? Date.now;
		this.#ttl = options.pendingTtlMs ?? 600_000;
		if (options.sweepIntervalMs !== 0) {
			this.#timer = setInterval(() => {
				void this.#run(async () => {}).catch(() => {});
			}, options.sweepIntervalMs ?? 60_000);
			this.#timer.unref();
		}
	}

	#run<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.#tail.then(async () => {
			if (this.#closed) throw new Error("Media store is closed.");
			for (const [id, entry] of this.#pending) if (entry.expires <= this.#now()) await this.#discard(id, entry);
			return operation();
		});
		this.#tail = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	async #discard(id: string, entry: Upload): Promise<void> {
		this.#pending.delete(id);
		await entry.handle.close();
		await fs.rm(entry.file, { force: true });
		await fs.rmdir(path.dirname(entry.file));
	}

	async close(): Promise<void> {
		this.#closed = true;
		clearInterval(this.#timer);
		await this.#tail;
		await Promise.all([...this.#pending].map(([id, entry]) => this.#discard(id, entry)));
	}

	upload(owner: string, params: Record<string, unknown>): Promise<{ uploadId: string }> {
		return this.#run(async () => {
			if (Object.keys(params).some(key => !fields.has(key))) throw new Error("Unknown upload field.");
			const { sessionId, sessionGeneration: generation, writerId, kind, name, size, offset, data } = params;
			if (!owner || writerId !== owner || typeof sessionId !== "string" || !sessionId)
				throw new Error("Invalid upload owner.");
			if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)
				throw new Error("Invalid session generation.");
			if (kind !== "video" && kind !== "audio") throw new Error("Invalid media kind.");
			validateDesktopAttachmentName(name);
			if (name.includes(":") || name.lastIndexOf(".") <= 0 || desktopMediaKind(name, `${kind}/webm`) !== kind)
				throw new Error("Invalid media extension.");
			if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1)
				throw new Error("Invalid media size.");
			if (size > DESKTOP_MEDIA_MAX_BYTES) throw new Error("Media exceeds 256 MiB.");
			if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
				throw new Error("Invalid chunk offset.");
			if (typeof data !== "string" || desktopAttachmentBase64Bytes(data) > DESKTOP_MEDIA_CHUNK_BYTES)
				throw new Error("Chunk exceeds 512 KiB.");
			const bytes = Buffer.from(data, "base64");
			if (offset + bytes.length > size) throw new Error("Chunk exceeds declared size.");
			let id = params.uploadId;
			if (!offset) {
				if (id !== undefined) throw new Error("First chunk must not specify uploadId.");
				if (this.#pending.size >= DESKTOP_ATTACHMENT_MAX_COUNT)
					throw new Error("At most 16 pending media uploads.");
				let total = size;
				for (const entry of this.#pending.values()) total += entry.size;
				if (total > 2 * DESKTOP_MEDIA_MAX_BYTES) throw new Error("Pending uploads exceed 512 MiB.");
				await fs.mkdir(this.#root, { recursive: true, mode: 0o700 });
				if (!(await fs.lstat(this.#root)).isDirectory()) throw new Error("Invalid media directory.");
				id = crypto.randomUUID();
				const dir = path.join(await fs.realpath(this.#root), String(id));
				await fs.mkdir(dir, { mode: 0o700 });
				const file = path.join(dir, name);
				const handle = await fs.open(file, "wx", 0o600);
				this.#pending.set(String(id), {
					owner,
					sessionId,
					generation,
					kind,
					name,
					size,
					file,
					handle,
					offset: 0,
					expires: 0,
				});
			}
			if (id === undefined) throw new Error("Continuation requires uploadId.");
			if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid media upload id.");
			const entry = this.#pending.get(id);
			if (!entry) throw new Error("Upload not found.");
			if (entry.owner !== owner) throw new Error("Upload not owned by this writer.");
			if (
				entry.name !== name ||
				entry.sessionId !== sessionId ||
				entry.generation !== generation ||
				entry.kind !== kind ||
				entry.size !== size
			)
				throw new Error("Upload metadata mismatch.");
			if (entry.offset !== offset) throw new Error("Unexpected upload offset.");
			try {
				await entry.handle.writeFile(bytes);
				entry.offset += bytes.length;
				entry.expires = this.#now() + this.#ttl;
				return { uploadId: id };
			} catch (error) {
				await this.#discard(id, entry);
				throw error;
			}
		});
	}

	/** Only committed references outlive the Host: a later video_read needs the original bytes. */
	take(owner: string, id: string, kind: "video" | "audio", name: string, generation: number): Promise<string> {
		return this.#run(async () => {
			const entry = this.#pending.get(id);
			if (!entry || entry.owner !== owner || entry.generation !== generation)
				throw new Error("Upload not owned by this writer.");
			if (entry.kind !== kind || entry.name !== name || entry.offset !== entry.size)
				throw new Error("Upload metadata mismatch.");
			const opened = await entry.handle.stat({ bigint: true });
			const current = await fs.lstat(entry.file, { bigint: true });
			if (
				!current.isFile() ||
				current.dev !== opened.dev ||
				current.ino !== opened.ino ||
				current.size !== BigInt(entry.size) ||
				(await fs.realpath(entry.file)) !== entry.file
			)
				throw new Error("Media source changed.");
			await entry.handle.sync();
			await entry.handle.close();
			this.#pending.delete(id);
			return entry.file;
		});
	}
}
