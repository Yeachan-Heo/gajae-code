/**
 * Session-scoped manager for agent output IDs.
 *
 * Ensures unique output IDs across task tool invocations within a session.
 * Prefixes each ID with a sequential number (e.g., "0-AuthProvider", "1-AuthApi").
 * If a parent prefix is provided, IDs are nested (e.g., "0-Auth.1-Subtask").
 *
 * This enables reliable agent:// URL resolution and prevents artifact collisions.
 */
import * as fs from "node:fs/promises";
import { isEnoent } from "@gajae-code/utils";
import { validateAllocatedTaskId, validateTaskId } from "./id";

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const RESERVED_OUTPUT_EXTENSIONS_PATTERN = "(?:md|jsonl|patch)";

/**
 * Manages agent output ID allocation to ensure uniqueness.
 *
 * Each allocated ID gets a numeric prefix based on allocation order.
 * If configured with a parent prefix, the numeric prefix is appended after
 * the parent (e.g., "0-Parent.0-Child").
 * On resume, scans existing files to find the next available index.
 */
export class AgentOutputManager {
	#nextId = 0;
	#syncedKey: string | undefined;
	#syncedOwnerToken: symbol | undefined;
	#syncedSessionIdentityGeneration: number | undefined;
	#inFlightScan?: {
		key: string;
		ownerToken: symbol | undefined;
		sessionIdentityGeneration: number | undefined;
		next: Promise<number>;
	};
	readonly #getArtifactsDir: () => string | null;
	readonly #parentPrefix: string | undefined;
	readonly #getAuthorizedArtifactsDirs: (() => readonly string[]) | undefined;
	readonly #getArtifactOwnerToken: (() => symbol) | undefined;
	readonly #getSessionIdentityGeneration: (() => number) | undefined;

	constructor(
		getArtifactsDir: () => string | null,
		options?: {
			parentPrefix?: string;
			getAuthorizedArtifactsDirs?: () => readonly string[];
			getArtifactOwnerToken?: () => symbol;
			getSessionIdentityGeneration?: () => number;
		},
	) {
		this.#getArtifactsDir = getArtifactsDir;
		this.#parentPrefix = options?.parentPrefix;
		this.#getAuthorizedArtifactsDirs = options?.getAuthorizedArtifactsDirs;
		this.#getArtifactOwnerToken = options?.getArtifactOwnerToken;
		this.#getSessionIdentityGeneration = options?.getSessionIdentityGeneration;
	}

	#currentDirs(): string[] {
		const dirs: string[] = [];
		const add = (dir: string | null | undefined) => {
			if (!dir || dirs.includes(dir)) return;
			dirs.push(dir);
		};
		add(this.#getArtifactsDir());
		for (const dir of this.#getAuthorizedArtifactsDirs?.() ?? []) add(dir);
		return dirs;
	}

	// Share one scan per active artifact authority (roots, owner token, and
	// transcript generation). Re-read them after every await, then reserve
	// synchronously. A move must never lower the in-memory cursor.
	async #withSynced<T>(reserve: () => T): Promise<T> {
		for (;;) {
			const dirs = this.#currentDirs();
			const key = JSON.stringify(dirs);
			const ownerToken = this.#getArtifactOwnerToken?.();
			const sessionIdentityGeneration = this.#getSessionIdentityGeneration?.();
			if (
				this.#syncedKey === key &&
				this.#syncedOwnerToken === ownerToken &&
				this.#syncedSessionIdentityGeneration === sessionIdentityGeneration
			)
				return reserve();
			this.#syncedKey = undefined;
			this.#syncedOwnerToken = undefined;
			this.#syncedSessionIdentityGeneration = undefined;
			if (
				this.#inFlightScan?.key !== key ||
				this.#inFlightScan.ownerToken !== ownerToken ||
				this.#inFlightScan.sessionIdentityGeneration !== sessionIdentityGeneration
			) {
				this.#inFlightScan = {
					key,
					ownerToken,
					sessionIdentityGeneration,
					next: this.#scanExistingOutputs(dirs),
				};
			}
			const scan = this.#inFlightScan;
			try {
				const next = await scan.next;
				if (this.#inFlightScan === scan) {
					this.#nextId = Math.max(this.#nextId, next);
					this.#syncedKey = key;
					this.#syncedOwnerToken = ownerToken;
					this.#syncedSessionIdentityGeneration = sessionIdentityGeneration;
				}
			} finally {
				if (this.#inFlightScan === scan) this.#inFlightScan = undefined;
			}
		}
	}

	/**
	 * Scan existing agent output files to find the next available ID.
	 * This ensures we don't overwrite outputs when resuming a session.
	 * Missing roots are empty; other scan failures propagate so a partial or
	 * failed scan can never lower the cursor or reuse existing outputs.
	 */
	async #scanExistingOutputs(dirs: readonly string[]): Promise<number> {
		const pattern = this.#parentPrefix
			? new RegExp(`^${escapeRegExp(this.#parentPrefix)}\\.(\\d+)-.*\\.${RESERVED_OUTPUT_EXTENSIONS_PATTERN}$`)
			: new RegExp(`^(\\d+)-.*\\.${RESERVED_OUTPUT_EXTENSIONS_PATTERN}$`);
		let maxId = -1;
		for (const dir of dirs) {
			let files: string[];
			try {
				files = await fs.readdir(dir);
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
			for (const file of files) {
				const match = file.match(pattern);
				if (!match) continue;
				const id = Number.parseInt(match[1], 10);
				if (id > maxId) maxId = id;
			}
		}
		return maxId + 1;
	}

	#prefix(): string {
		return this.#parentPrefix ? `${validateAllocatedTaskId(this.#parentPrefix)}.` : "";
	}

	/**
	 * Allocate a unique ID with numeric prefix.
	 *
	 * @param id Requested ID (e.g., "AuthProvider")
	 * @returns Unique ID with prefix (e.g., "0-AuthProvider")
	 */
	async allocate(id: string): Promise<string> {
		return this.#withSynced(() => `${this.#prefix()}${this.#nextId++}-${validateTaskId(id)}`);
	}

	/**
	 * Allocate unique IDs for a batch of tasks.
	 *
	 * @param ids Array of requested IDs
	 * @returns Array of unique IDs in same order
	 */
	async allocateBatch(ids: string[]): Promise<string[]> {
		return this.#withSynced(() => {
			const prefix = this.#prefix();
			return ids.map(id => `${prefix}${this.#nextId++}-${validateTaskId(id)}`);
		});
	}

	/**
	 * Get the next ID that would be allocated (without allocating).
	 */
	async peekNextIndex(): Promise<number> {
		return this.#withSynced(() => this.#nextId);
	}

	/**
	 * Reset state (primarily for testing).
	 */
	reset(): void {
		this.#nextId = 0;
		this.#syncedKey = undefined;
		this.#syncedOwnerToken = undefined;
		this.#syncedSessionIdentityGeneration = undefined;
		this.#inFlightScan = undefined;
	}
}
