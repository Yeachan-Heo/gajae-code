import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { SdkFrame } from "./host/types";

/** Credential-free, process-private snapshot; never part of a public spawn receipt. */
export interface InheritedContext {
	version: 1;
	agentDir: string;
	auth: "persisted";
	authStore: string;
	modelId: string;
	tools: string[];
	readOnly: boolean;
	plan: boolean;
}

export interface InheritedContextBinding {
	childId: string;
	leaseId: string;
	grantEpoch: string;
}

export function isInheritedContext(value: unknown): value is InheritedContext {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return (
		Object.keys(item).every(key =>
			["version", "agentDir", "auth", "authStore", "modelId", "tools", "readOnly", "plan"].includes(key),
		) &&
		item.version === 1 &&
		item.auth === "persisted" &&
		typeof item.authStore === "string" &&
		/^[a-f0-9]{64}$/.test(item.authStore) &&
		typeof item.modelId === "string" &&
		item.modelId.length > 0 &&
		item.modelId.length <= 512 &&
		typeof item.agentDir === "string" &&
		item.agentDir.length > 0 &&
		typeof item.readOnly === "boolean" &&
		typeof item.plan === "boolean" &&
		Array.isArray(item.tools) &&
		item.tools.length <= 1024 &&
		item.tools.every(tool => typeof tool === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(tool))
	);
}

export function isInheritedContextBinding(value: unknown): value is InheritedContextBinding {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return (
		Object.keys(item).length === 3 &&
		[item.childId, item.leaseId, item.grantEpoch].every(
			part => typeof part === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(part),
		)
	);
}

function signature(key: string, binding: InheritedContextBinding, context: InheritedContext): string {
	return createHmac("sha256", Buffer.from(key, "hex"))
		.update(
			JSON.stringify([
				"inherited-context-v1",
				binding.childId,
				binding.leaseId,
				binding.grantEpoch,
				context.version,
				context.agentDir,
				context.auth,
				context.authStore,
				context.modelId,
				context.tools,
				context.readOnly,
				context.plan,
			]),
		)
		.digest("hex");
}

export function inheritedContextFrame(
	key: string,
	binding: InheritedContextBinding,
	context: InheritedContext,
): SdkFrame {
	return {
		type: "inherited_context_install",
		id: binding.childId,
		binding,
		context,
		signature: signature(key, binding, context),
	};
}

export function credentialStoreFingerprint(identity: string): string {
	return createHash("sha256").update(identity).digest("hex");
}

/** Constructed before the host is reachable; no control can make installation optional. */
export class InheritedContextGate {
	readonly #binding: InheritedContextBinding;
	readonly #key: string;
	readonly #agentDir: string;
	readonly #modelId: string;
	#context: InheritedContext | undefined;
	readonly #installation = Promise.withResolvers<boolean>();
	#expired = false;
	#authStore: string | undefined;

	constructor(key: string, binding: InheritedContextBinding, agentDir: string, modelId: string) {
		this.#key = key;
		this.#binding = Object.freeze({ ...binding });
		this.#agentDir = agentDir;
		this.#modelId = modelId;
	}

	get installed(): boolean {
		return this.#context !== undefined;
	}

	bindCredentialStore(identity: string): void {
		if (this.#authStore !== undefined || this.installed)
			throw new Error("Inherited credential authority is already bound.");
		this.#authStore = credentialStoreFingerprint(identity);
	}

	install(frame: SdkFrame): boolean {
		if (
			this.installed ||
			this.#expired ||
			!isInheritedContextBinding(frame.binding) ||
			!isInheritedContext(frame.context)
		)
			return false;
		const binding = frame.binding;
		if (
			binding.childId !== this.#binding.childId ||
			binding.leaseId !== this.#binding.leaseId ||
			binding.grantEpoch !== this.#binding.grantEpoch ||
			frame.context.agentDir !== this.#agentDir ||
			frame.context.authStore !== this.#authStore ||
			frame.context.modelId !== this.#modelId ||
			typeof frame.signature !== "string" ||
			!/^[a-f0-9]{64}$/.test(frame.signature)
		)
			return false;
		const expected = signature(this.#key, binding, frame.context);
		if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(frame.signature, "hex"))) return false;
		this.#context = { ...frame.context, tools: [...frame.context.tools] };
		this.#installation.resolve(true);
		return true;
	}

	async awaitInstallation(timeoutMs: number): Promise<boolean> {
		const timer = setTimeout(() => {
			if (this.installed) return;
			this.#expired = true;
			this.#installation.resolve(false);
		}, timeoutMs);
		try {
			return await this.#installation.promise;
		} finally {
			clearTimeout(timer);
		}
	}

	assertTurn(): void {
		if (!this.installed) throw new Error("Inherited context must be installed before accepting a turn.");
	}

	assertTool(name: string): void {
		this.assertTurn();
		const context = this.#context!;
		if (
			!context.tools.includes(name) ||
			((context.readOnly || context.plan) && !["read", "find", "search"].includes(name))
		)
			throw new Error("Tool execution is prohibited by inherited parent restrictions.");
	}
}
