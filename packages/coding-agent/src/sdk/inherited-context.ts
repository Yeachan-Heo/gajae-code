import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { SdkFrame } from "./host/types";

/**
 * Tools that can execute arbitrary processes/code or otherwise bypass the
 * hosted child's row-scoped credential store and filesystem credential
 * boundary. An ordinary hosted child has no verified sandbox, so these tools
 * are never inherited.
 */
export const INHERITED_CONTEXT_DENIED_TOOLS: ReadonlySet<string> = new Set([
	"bash",
	"bisect",
	"browser",
	"computer",
	"debug",
	"eval",
	"lsp",
	"monitor",
	"python",
	"recipe",
	"ssh",
	"subagent",
	"subsession",
	"task",
]);

/**
 * Parent tools that grant process-execution authority for Broker-side worktree
 * preparation. `subsession` is excluded: enabling subsession does not by itself
 * grant shell or code-execution authority.
 */
export const INHERITED_CONTEXT_EXECUTION_TOOLS: ReadonlySet<string> = new Set(
	[...INHERITED_CONTEXT_DENIED_TOOLS].filter(name => name !== "subsession"),
);

/** Derive process-execution authority from the parent's pre-filter active tools. */
export function inheritedContextProcessExecution(activeToolNames: readonly string[]): boolean {
	return activeToolNames.some(name => INHERITED_CONTEXT_EXECUTION_TOOLS.has(name));
}

/** Remove tools a hosted child must never be authorized to execute. */
export function filterInheritedContextTools(activeToolNames: readonly string[]): string[] {
	return activeToolNames.filter(name => !INHERITED_CONTEXT_DENIED_TOOLS.has(name));
}

/** Credential-free, process-private snapshot; never part of a public spawn receipt. */
export interface InheritedContext {
	version: 1;
	agentDir: string;
	auth: "persisted";
	authStore: string;
	credentialRowId: number;
	enableMcpAutoload: boolean;
	requireProjectMcpOptIn?: true;
	modelId: string;
	tools: string[];
	/** Active MCP tool name -> parent-authorized server implementation identity. */
	mcpTools: Record<string, string>;
	readOnly: boolean;
	plan: boolean;
	processExecution: boolean;
}

export interface InheritedContextBinding {
	childId: string;
	leaseId: string;
	grantEpoch: string;
}

export interface InheritedLaunchBinding extends InheritedContextBinding {
	credentialRowId: number;
	enableMcpAutoload: boolean;
	requireProjectMcpOptIn?: true;
}

/** Only pre-discovery authority crosses the launch boundary, never the parent's tool list. */
export function inheritedLaunchPolicy(context: InheritedContext) {
	return {
		credentialRowId: context.credentialRowId,
		enableMcpAutoload: context.enableMcpAutoload,
		...(context.requireProjectMcpOptIn ? { requireProjectMcpOptIn: true as const } : {}),
	};
}

function isCredentialRowId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isInheritedLaunchBinding(value: unknown): value is InheritedLaunchBinding {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const { enableMcpAutoload, requireProjectMcpOptIn, credentialRowId, ...binding } = value as Record<string, unknown>;
	return (
		typeof enableMcpAutoload === "boolean" &&
		(requireProjectMcpOptIn === undefined || requireProjectMcpOptIn === true) &&
		isCredentialRowId(credentialRowId) &&
		isInheritedContextBinding(binding)
	);
}

export function isInheritedContext(value: unknown): value is InheritedContext {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return (
		Object.keys(item).every(key =>
			[
				"version",
				"agentDir",
				"auth",
				"authStore",
				"credentialRowId",
				"enableMcpAutoload",
				"requireProjectMcpOptIn",
				"modelId",
				"tools",
				"mcpTools",
				"readOnly",
				"plan",
				"processExecution",
			].includes(key),
		) &&
		item.version === 1 &&
		item.auth === "persisted" &&
		typeof item.enableMcpAutoload === "boolean" &&
		(item.requireProjectMcpOptIn === undefined || item.requireProjectMcpOptIn === true) &&
		isCredentialRowId(item.credentialRowId) &&
		typeof item.authStore === "string" &&
		/^[a-f0-9]{64}$/.test(item.authStore) &&
		typeof item.modelId === "string" &&
		item.modelId.length > 0 &&
		item.modelId.length <= 512 &&
		typeof item.agentDir === "string" &&
		item.agentDir.length > 0 &&
		typeof item.readOnly === "boolean" &&
		typeof item.plan === "boolean" &&
		typeof item.processExecution === "boolean" &&
		Array.isArray(item.tools) &&
		item.tools.length <= 1024 &&
		item.tools.every(tool => typeof tool === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(tool)) &&
		isInheritedMcpToolBindings(item.mcpTools)
	);
}

function isInheritedMcpToolBindings(value: unknown): value is Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const entries = Object.entries(value);
	return (
		entries.length <= 1024 &&
		entries.every(
			([name, identity]) =>
				/^[A-Za-z0-9_.:-]{1,256}$/.test(name) && typeof identity === "string" && /^[a-f0-9]{64}$/.test(identity),
		)
	);
}

function canonicalMcpToolBindings(bindings: Record<string, string>): Array<[string, string]> {
	return Object.entries(bindings).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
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
				context.credentialRowId,
				context.enableMcpAutoload,
				context.modelId,
				context.tools,
				canonicalMcpToolBindings(context.mcpTools),
				context.readOnly,
				context.plan,
				context.processExecution,
				...(context.requireProjectMcpOptIn ? ["requireProjectMcpOptIn"] : []),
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

/** Private control carried on the existing control envelope, never public turn.abort. */
export const SCOPED_SEED_ABORT_OPERATION = "subsession.seed.abort";

function seedAbortSignature(key: string, binding: InheritedContextBinding, expectedSdkRunToken: string): string {
	return createHmac("sha256", Buffer.from(key, "hex"))
		.update(
			JSON.stringify([
				SCOPED_SEED_ABORT_OPERATION,
				binding.childId,
				binding.leaseId,
				binding.grantEpoch,
				expectedSdkRunToken,
			]),
		)
		.digest("hex");
}

export function scopedSeedAbortInput(
	key: string,
	binding: InheritedContextBinding,
	expectedSdkRunToken: string,
): Record<string, unknown> {
	return { binding, expectedSdkRunToken, signature: seedAbortSignature(key, binding, expectedSdkRunToken) };
}

/** Constructed before the host is reachable; no control can make installation optional. */
export class InheritedContextGate {
	readonly #binding: InheritedLaunchBinding;
	readonly #key: string;
	readonly #agentDir: string;
	readonly #modelId: string;
	#context: InheritedContext | undefined;
	readonly #installation = Promise.withResolvers<boolean>();
	#expired = false;
	#authStore: string | undefined;

	get enableMcpAutoload(): boolean {
		return this.#binding.enableMcpAutoload;
	}

	get requireProjectMcpOptIn(): boolean {
		return this.#binding.requireProjectMcpOptIn === true;
	}

	get credentialRowId(): number {
		return this.#binding.credentialRowId;
	}

	constructor(key: string, binding: InheritedLaunchBinding, agentDir: string, modelId: string) {
		this.#key = key;
		this.#binding = Object.freeze({ ...binding });
		this.#agentDir = agentDir;
		this.#modelId = modelId;
	}

	get installed(): boolean {
		return this.#context !== undefined;
	}

	/** Parent-authorized MCP server implementation identities; undefined until the signed context is installed. */
	authorizedMcpToolIdentities(): ReadonlySet<string> | undefined {
		if (!this.#context) return undefined;
		return new Set(Object.values(this.#context.mcpTools));
	}

	/** Returns only the authenticated exact run; never grants generic operator authority. */
	seedAbortRun(input: unknown): string | undefined {
		if (!this.installed || !input || typeof input !== "object" || Array.isArray(input)) return undefined;
		const value = input as Record<string, unknown>;
		if (
			Object.keys(value).some(key => !["binding", "expectedSdkRunToken", "signature"].includes(key)) ||
			!isInheritedContextBinding(value.binding) ||
			typeof value.expectedSdkRunToken !== "string" ||
			!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}:[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.expectedSdkRunToken) ||
			typeof value.signature !== "string" ||
			!/^[a-f0-9]{64}$/.test(value.signature)
		)
			return undefined;
		const binding = value.binding;
		if (
			binding.childId !== this.#binding.childId ||
			binding.leaseId !== this.#binding.leaseId ||
			binding.grantEpoch !== this.#binding.grantEpoch
		)
			return undefined;
		const expected = seedAbortSignature(this.#key, binding, value.expectedSdkRunToken);
		return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(value.signature, "hex"))
			? value.expectedSdkRunToken
			: undefined;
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
			frame.context.credentialRowId !== this.credentialRowId ||
			frame.context.enableMcpAutoload !== this.enableMcpAutoload ||
			frame.context.requireProjectMcpOptIn !== this.#binding.requireProjectMcpOptIn ||
			frame.context.modelId !== this.#modelId ||
			typeof frame.signature !== "string" ||
			!/^[a-f0-9]{64}$/.test(frame.signature)
		)
			return false;
		const expected = signature(this.#key, binding, frame.context);
		if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(frame.signature, "hex"))) return false;
		this.#context = {
			...frame.context,
			tools: [...frame.context.tools],
			mcpTools: { ...frame.context.mcpTools },
		};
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

	assertTool(name: string, mcpServerIdentity?: string | null, builtinProvenance = false): void {
		this.assertTurn();
		const context = this.#context!;
		if (INHERITED_CONTEXT_DENIED_TOOLS.has(name)) {
			throw new Error("Tool execution is prohibited by inherited parent restrictions.");
		}
		if (
			!context.tools.includes(name) ||
			((context.readOnly || context.plan) && (!["read", "find", "search"].includes(name) || !builtinProvenance))
		)
			throw new Error("Tool execution is prohibited by inherited parent restrictions.");
		const expectedMcpIdentity = Object.hasOwn(context.mcpTools, name) ? context.mcpTools[name] : undefined;
		if (
			(mcpServerIdentity !== undefined &&
				(typeof mcpServerIdentity !== "string" || expectedMcpIdentity !== mcpServerIdentity)) ||
			(mcpServerIdentity === undefined && expectedMcpIdentity !== undefined)
		)
			throw new Error("Tool execution is prohibited by inherited parent restrictions.");
	}
}
