import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { DesktopFrame, DesktopRequest, RemoteStatus } from "../protocol";
import { RemoteManager } from "./manager";
import { connectSSH, sshAliases, validateTarget } from "./ssh";

// Each profile owns its own stream, generation and delivery journal. Inspecting a
// different machine must not close a background turn or redirect an in-flight RPC.
function profileKey(target: string): string {
	return new Bun.CryptoHasher("sha256").update(target).digest("hex");
}

export class RemotePool {
	readonly #profiles = new Map<string, RemoteManager>();
	readonly #statuses = new Map<string, RemoteStatus>();
	readonly #root: string;
	#selected = "";
	#aliases: string[] = [];
	#init?: Promise<void>;
	#closed = false;

	constructor(
		directory: string,
		readonly emit: (frame: DesktopFrame) => void,
		readonly dial = connectSSH,
	) {
		this.#root = path.join(directory, "ssh");
	}

	#snapshot(): RemoteStatus {
		const selected = this.#statuses.get(this.#selected) ?? {
			target: this.#selected,
			generation: "",
			status: "offline",
			autoReconnect: true,
			unknown: [],
			aliases: [],
		};
		return {
			...selected,
			aliases: this.#aliases,
			peers: Array.from(this.#statuses.values()).filter(s => s.target !== this.#selected),
		};
	}
	#publish(): RemoteStatus {
		const state = this.#snapshot();
		if (!this.#closed) this.emit({ type: "remote-status", state });
		return state;
	}
	#profile(target: string): RemoteManager {
		const existing = this.#profiles.get(target);
		if (existing) return existing;
		const profile = new RemoteManager(
			path.join(this.#root, profileKey(target)),
			frame => {
				if (this.#closed) return;
				if (frame.type !== "remote-status") return this.emit(frame);
				if (frame.state.target !== target) return;
				this.#statuses.set(target, frame.state);
				this.#publish();
			},
			this.dial,
			{ target },
		);
		this.#profiles.set(target, profile);
		return profile;
	}
	async #load(): Promise<void> {
		this.#aliases = await sshAliases().catch(() => []);
		await fs.mkdir(this.#root, { recursive: true, mode: 0o700 });
		const entries = await fs.readdir(this.#root, { withFileTypes: true });
		for (const item of entries) {
			if (!item.isDirectory() || !/^[0-9a-f]{64}$/.test(item.name)) continue;
			const file = Bun.file(path.join(this.#root, item.name, "connections.json"));
			if (!(await file.exists())) continue;
			const { target } = await file.json();
			if (typeof target !== "string" || profileKey(validateTarget(target)) !== item.name)
				throw new Error("Invalid saved SSH destination");
			if (this.#closed) return;
			this.#selected ||= target;
			await this.#profile(target).action({ action: "status" });
		}
	}
	async #dispatch(params: Record<string, unknown>): Promise<unknown> {
		this.#init ??= this.#load();
		await this.#init;
		if (this.#closed) throw new Error("Remote connections are closed");
		if (params.action === "status") return this.#publish();
		if (typeof params.target !== "string") throw new Error("Missing SSH destination");
		if (params.action === "inspect") {
			if (params.target && !this.#profiles.has(params.target)) throw new Error("Unknown SSH destination");
			this.#selected = params.target;
			return this.#publish();
		}
		const target = validateTarget(params.target);
		if (params.action === "connect") {
			const directory = path.join(this.#root, profileKey(target));
			await fs.mkdir(directory, { recursive: true, mode: 0o700 });
			if (!(await fs.lstat(directory)).isDirectory() || this.#closed)
				throw new Error("Invalid SSH profile directory");
			this.#selected = target;
			this.#profile(target);
		}
		const manager = this.#profiles.get(target);
		if (!manager) throw new Error("Unknown SSH destination");
		const result = await manager.action(params);
		return params.action === "request" || params.action === "folders" ? result : this.#snapshot();
	}
	async handle({ id, params }: DesktopRequest): Promise<void> {
		try {
			this.emit({ type: "response", id, ok: true, result: await this.#dispatch(params) });
		} catch (error) {
			this.emit({
				type: "response",
				id,
				ok: false,
				error: error instanceof Error ? error.message : "Remote connection failed",
			});
		}
	}
	async close(): Promise<void> {
		this.#closed = true;
		await Promise.all(Array.from(this.#profiles.values(), profile => profile.close()));
	}
}
