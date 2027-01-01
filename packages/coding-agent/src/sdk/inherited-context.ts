import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { HOSTED_CHILDREN_MAX_DEPTH } from "./broker/spawn-authority";
import type { SdkFrame } from "./host/types";

export type InheritedRuntimeAuth =
	| { kind: "api_key"; provider: string; apiKey: string }
	| { kind: "credential_selector"; provider: string; selector: { kind: string; value: string } }
	| { kind: "preferred_credential_selector"; provider: string; selector: { kind: string; value: string } };

export interface SealedRuntimeAuth {
	algorithm: "aes-256-gcm";
	iv: string;
	tag: string;
	ciphertext: string;
}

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
 * Parent tools that grant local process-execution authority for Broker-side
 * worktree preparation. Only tools that execute local processes or code belong
 * here: remote-command tools such as `ssh` and orchestration tools such as
 * `subsession`, `subagent`, or `task` do not authorize local package
 * installation or repository-controlled lifecycle scripts.
 */
export const INHERITED_CONTEXT_EXECUTION_TOOLS: ReadonlySet<string> = new Set([
	"bash",
	"bisect",
	"computer",
	"debug",
	"eval",
	"lsp",
	"monitor",
	"python",
	"recipe",
]);

/** Derive local process-execution authority from the parent's pre-filter active tools. */
export function inheritedContextProcessExecution(activeToolNames: readonly string[]): boolean {
	return activeToolNames.some(name => INHERITED_CONTEXT_EXECUTION_TOOLS.has(name));
}

export const INHERITED_CONTEXT_INSTALL_V1 = "inherited_context_install_v1";
export const INHERITED_CONTEXT_INSTALL_V2 = "inherited_context_install_v2";
/** Optional policy extension: legacy V1 and V2 validators reject unfamiliar fields. */
export const INHERITED_PROJECT_PLUGIN_POLICY = "inherited_project_plugin_policy_v1";

/** Remove tools a hosted child must never be authorized to execute. */
export function filterInheritedContextTools(activeToolNames: readonly string[]): string[] {
	return activeToolNames.filter(name => !INHERITED_CONTEXT_DENIED_TOOLS.has(name));
}

interface InheritedContextBase {
	agentDir: string;
	auth: "persisted" | "runtime";
	authStore: string;
	/** Persisted credential row the parent binds; absent for sealed runtime credentials. */
	credentialRowId?: number;
	enableMcpAutoload: boolean;
	requireProjectMcpOptIn?: true;
	disableProjectPlugins?: true;
	modelId: string;
	tools: string[];
	/** Active MCP tool name -> parent-authorized server implementation identity. */
	mcpTools: Record<string, string>;
	readOnly: boolean;
	plan: boolean;
	runtimeAuth?: SealedRuntimeAuth;
	clientOnlyCapabilities?: string[];
	rootSessionId?: string;
	depth?: number;
}

/** The original V1 wire contract; it carries no explicit process-execution bit. */
export interface InheritedContextV1 extends InheritedContextBase {
	version: 1;
}

/** V2 adds an explicit, signed local process-execution authority bit. */
export interface InheritedContextV2 extends InheritedContextBase {
	version: 2;
	processExecution: boolean;
}

/** Credential-free, process-private snapshot; never part of a public spawn receipt. */
export type InheritedContext = InheritedContextV1 | InheritedContextV2;

/** V1 contexts carry no explicit local execution authority, so they fail closed. */
export function inheritedContextGrantsProcessExecution(context: InheritedContext): boolean {
	return context.version === 2 && context.processExecution === true;
}

/** Project a context onto the wire version a negotiated peer supports. */
export function inheritedContextForVersion(context: InheritedContext, version: 1 | 2): InheritedContext {
	if (version === 2) return context;
	if (context.version === 1) return context;
	const { processExecution: _processExecution, ...common } = context;
	return { ...common, version: 1 };
}

export interface InheritedContextBinding {
	childId: string;
	leaseId: string;
	grantEpoch: string;
}

export interface InheritedLaunchBinding extends InheritedContextBinding {
	/** Persisted credential row to bind; absent when the parent authorizes sealed runtime credentials. */
	credentialRowId?: number;
	enableMcpAutoload: boolean;
	requireProjectMcpOptIn?: true;
	disableProjectPlugins?: true;
}

/** Only pre-discovery authority crosses the launch boundary, never the parent's tool list. */
export function inheritedLaunchPolicy(context: InheritedContext) {
	const credentialRowId = context.credentialRowId;
	return {
		...(credentialRowId === undefined ? {} : { credentialRowId }),
		enableMcpAutoload: context.enableMcpAutoload,
		...(context.requireProjectMcpOptIn ? { requireProjectMcpOptIn: true as const } : {}),
		...(context.disableProjectPlugins ? { disableProjectPlugins: true as const } : {}),
	};
}

function isCredentialRowId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isInheritedLaunchBinding(value: unknown): value is InheritedLaunchBinding {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const { enableMcpAutoload, requireProjectMcpOptIn, disableProjectPlugins, credentialRowId, ...binding } =
		value as Record<string, unknown>;
	return (
		typeof enableMcpAutoload === "boolean" &&
		(requireProjectMcpOptIn === undefined || requireProjectMcpOptIn === true) &&
		(disableProjectPlugins === undefined || disableProjectPlugins === true) &&
		(credentialRowId === undefined || isCredentialRowId(credentialRowId)) &&
		isInheritedContextBinding(binding)
	);
}

function isRuntimeAuthSelector(value: unknown): value is { kind: string; value: string } {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const selector = value as Record<string, unknown>;
	return (
		Object.keys(selector).length === 2 &&
		typeof selector.kind === "string" &&
		typeof selector.value === "string" &&
		selector.kind.length > 0 &&
		selector.value.length > 0
	);
}

/** Maximum serialized plaintext bytes of one sealed runtime credential handoff. */
export const MAX_INHERITED_RUNTIME_AUTH_BYTES = 48 * 1024;
/** Unpadded base64url ceiling for MAX_INHERITED_RUNTIME_AUTH_BYTES ciphertext bytes. */
export const MAX_SEALED_RUNTIME_AUTH_CIPHERTEXT_CHARS = (MAX_INHERITED_RUNTIME_AUTH_BYTES / 3) * 4;

function isSealedRuntimeAuth(value: unknown): value is SealedRuntimeAuth {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const sealed = value as Record<string, unknown>;
	return (
		Object.keys(sealed).length === 4 &&
		sealed.algorithm === "aes-256-gcm" &&
		typeof sealed.iv === "string" &&
		typeof sealed.tag === "string" &&
		typeof sealed.ciphertext === "string" &&
		/^[A-Za-z0-9_-]{16,64}$/.test(sealed.iv) &&
		/^[A-Za-z0-9_-]{16,64}$/.test(sealed.tag) &&
		sealed.ciphertext.length >= 1 &&
		sealed.ciphertext.length <= MAX_SEALED_RUNTIME_AUTH_CIPHERTEXT_CHARS &&
		/^[A-Za-z0-9_-]+$/.test(sealed.ciphertext)
	);
}

export function isInheritedRuntimeAuth(value: unknown): value is InheritedRuntimeAuth {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	if (typeof item.provider !== "string" || item.provider.length === 0 || item.provider.length > 256) return false;
	let valid = false;
	if (item.kind === "api_key") {
		valid =
			Object.keys(item).length === 3 &&
			typeof item.apiKey === "string" &&
			item.apiKey.length > 0 &&
			item.apiKey.length <= 32_768;
	} else if (item.kind === "credential_selector" || item.kind === "preferred_credential_selector") {
		valid = Object.keys(item).length === 3 && isRuntimeAuthSelector(item.selector);
	}
	return valid && Buffer.byteLength(JSON.stringify(item), "utf8") <= MAX_INHERITED_RUNTIME_AUTH_BYTES;
}

function runtimeAuthKey(key: string): Buffer {
	return createHash("sha256").update("inherited-runtime-auth-v1").update(Buffer.from(key, "hex")).digest();
}

export function sealRuntimeAuth(key: string, runtimeAuth: InheritedRuntimeAuth): SealedRuntimeAuth {
	if (!isInheritedRuntimeAuth(runtimeAuth))
		throw new Error(
			`Inherited runtime credential is invalid or exceeds the ${MAX_INHERITED_RUNTIME_AUTH_BYTES}-byte sealed handoff limit.`,
		);
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", runtimeAuthKey(key), iv);
	const ciphertext = Buffer.concat([cipher.update(JSON.stringify(runtimeAuth), "utf8"), cipher.final()]);
	const tag = cipher.getAuthTag();
	return {
		algorithm: "aes-256-gcm",
		iv: iv.toString("base64url"),
		tag: tag.toString("base64url"),
		ciphertext: ciphertext.toString("base64url"),
	};
}

export function openRuntimeAuth(key: string, sealed: SealedRuntimeAuth): InheritedRuntimeAuth | undefined {
	try {
		const decipher = createDecipheriv("aes-256-gcm", runtimeAuthKey(key), Buffer.from(sealed.iv, "base64url"));
		decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
		const plaintext = Buffer.concat([
			decipher.update(Buffer.from(sealed.ciphertext, "base64url")),
			decipher.final(),
		]).toString("utf8");
		const parsed: unknown = JSON.parse(plaintext);
		return isInheritedRuntimeAuth(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

const INHERITED_CONTEXT_KEYS = [
	"version",
	"agentDir",
	"auth",
	"authStore",
	"credentialRowId",
	"enableMcpAutoload",
	"requireProjectMcpOptIn",
	"disableProjectPlugins",
	"modelId",
	"tools",
	"mcpTools",
	"readOnly",
	"plan",
	"runtimeAuth",
	"clientOnlyCapabilities",
	"rootSessionId",
	"depth",
] as const;

function isInheritedContextCommon(item: Record<string, unknown>): boolean {
	const auth = item.auth;
	return (
		(auth === "persisted" || auth === "runtime") &&
		(auth === "runtime" ? isSealedRuntimeAuth(item.runtimeAuth) : item.runtimeAuth === undefined) &&
		(auth === "persisted"
			? isCredentialRowId(item.credentialRowId)
			: item.credentialRowId === undefined || isCredentialRowId(item.credentialRowId)) &&
		typeof item.enableMcpAutoload === "boolean" &&
		(item.requireProjectMcpOptIn === undefined || item.requireProjectMcpOptIn === true) &&
		(item.disableProjectPlugins === undefined || item.disableProjectPlugins === true) &&
		(item.clientOnlyCapabilities === undefined ||
			(Array.isArray(item.clientOnlyCapabilities) &&
				item.clientOnlyCapabilities.length <= 32 &&
				item.clientOnlyCapabilities.every(
					capability => typeof capability === "string" && capability.length <= 128,
				))) &&
		(item.rootSessionId === undefined ||
			(typeof item.rootSessionId === "string" &&
				item.rootSessionId.length > 0 &&
				item.rootSessionId.length <= 256)) &&
		(item.depth === undefined ||
			(typeof item.depth === "number" && Number.isInteger(item.depth) && item.depth >= 0 && item.depth <= 64)) &&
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
		item.tools.every(tool => typeof tool === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(tool)) &&
		isInheritedMcpToolBindings(item.mcpTools)
	);
}

export function isInheritedContextV1(value: unknown): value is InheritedContextV1 {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return (
		item.version === 1 &&
		Object.keys(item).every(key => (INHERITED_CONTEXT_KEYS as readonly string[]).includes(key)) &&
		isInheritedContextCommon(item)
	);
}

export function isInheritedContextV2(value: unknown): value is InheritedContextV2 {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return (
		item.version === 2 &&
		Object.keys(item).every(
			key => key === "processExecution" || (INHERITED_CONTEXT_KEYS as readonly string[]).includes(key),
		) &&
		typeof item.processExecution === "boolean" &&
		isInheritedContextCommon(item)
	);
}

export function isInheritedContext(value: unknown): value is InheritedContext {
	return isInheritedContextV1(value) || isInheritedContextV2(value);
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
	const common = [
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
	];
	const extension = [
		...(context.runtimeAuth ? [context.runtimeAuth.iv, context.runtimeAuth.tag, context.runtimeAuth.ciphertext] : []),
		...(context.clientOnlyCapabilities !== undefined ? [context.clientOnlyCapabilities] : []),
		...(context.rootSessionId !== undefined ? [context.rootSessionId] : []),
		...(context.depth !== undefined ? [context.depth] : []),
	];
	const payload =
		context.version === 1
			? [
					"inherited-context-v1",
					...common,
					...(context.requireProjectMcpOptIn ? ["requireProjectMcpOptIn"] : []),
					...(context.disableProjectPlugins ? ["disableProjectPlugins"] : []),
					...extension,
				]
			: [
					"inherited-context-v2",
					...common,
					context.processExecution,
					...(context.requireProjectMcpOptIn ? ["requireProjectMcpOptIn"] : []),
					...(context.disableProjectPlugins ? ["disableProjectPlugins"] : []),
					...extension,
				];
	return createHmac("sha256", Buffer.from(key, "hex")).update(JSON.stringify(payload)).digest("hex");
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

/** Signed tool allowlist for a hosted child at `childDepth`. A child may spawn only while its own children remain inside the Broker's root depth budget. */
const CLIENT_ROUTED_TOOL_CAPABILITIES: Record<string, string> = {
	read: "fs.readTextFile",
	write: "fs.writeTextFile",
	bash: "terminal",
};

export function hostedChildToolAllowlist(
	activeToolNames: readonly string[],
	childDepth: number,
	omitGoal: boolean,
	clientOnlyCapabilities: readonly string[] = [],
): string[] {
	const allowSubsession = childDepth < HOSTED_CHILDREN_MAX_DEPTH;
	const clientOnly = new Set(clientOnlyCapabilities);
	return activeToolNames.filter(name => {
		const clientCapability = CLIENT_ROUTED_TOOL_CAPABILITIES[name];
		if (clientCapability && clientOnly.has(clientCapability)) return false;
		if (name === "subsession") return allowSubsession;
		return name !== "goal" || !omitGoal;
	});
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
	#runtimeAuth: InheritedRuntimeAuth | undefined;
	readonly #installListeners = new Set<
		(context: InheritedContext, runtimeAuth: InheritedRuntimeAuth | undefined) => void
	>();
	readonly #installation = Promise.withResolvers<boolean>();
	#expired = false;
	#authStore: string | undefined;

	get enableMcpAutoload(): boolean {
		return this.#binding.enableMcpAutoload;
	}

	get requireProjectMcpOptIn(): boolean {
		return this.#binding.requireProjectMcpOptIn === true;
	}

	get disableProjectPlugins(): boolean {
		return this.#binding.disableProjectPlugins === true;
	}

	get credentialRowId(): number | undefined {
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

	get runtimeAuth(): InheritedRuntimeAuth | undefined {
		return this.#runtimeAuth;
	}

	get context(): InheritedContext | undefined {
		return this.#context;
	}

	onInstall(listener: (context: InheritedContext, runtimeAuth: InheritedRuntimeAuth | undefined) => void): () => void {
		this.#installListeners.add(listener);
		if (this.#context) listener(this.#context, this.#runtimeAuth);
		return () => this.#installListeners.delete(listener);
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
			frame.context.disableProjectPlugins !== this.#binding.disableProjectPlugins ||
			frame.context.modelId !== this.#modelId ||
			typeof frame.signature !== "string" ||
			!/^[a-f0-9]{64}$/.test(frame.signature)
		)
			return false;
		const expected = signature(this.#key, binding, frame.context);
		if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(frame.signature, "hex"))) return false;
		let runtimeAuth: InheritedRuntimeAuth | undefined;
		if (frame.context.runtimeAuth) {
			runtimeAuth = openRuntimeAuth(this.#key, frame.context.runtimeAuth);
			if (!runtimeAuth) return false;
		}
		const context: InheritedContext = {
			...frame.context,
			tools: [...frame.context.tools],
			mcpTools: { ...frame.context.mcpTools },
		};
		this.#context = context;
		this.#runtimeAuth = runtimeAuth;
		this.#installation.resolve(true);
		for (const listener of this.#installListeners) listener(context, this.#runtimeAuth);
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
		const clientCapability = CLIENT_ROUTED_TOOL_CAPABILITIES[name];
		const subsessionDepthAllowsDelegation =
			name === "subsession" && context.depth !== undefined && context.depth < HOSTED_CHILDREN_MAX_DEPTH;
		if (INHERITED_CONTEXT_DENIED_TOOLS.has(name) && !subsessionDepthAllowsDelegation) {
			throw new Error("Tool execution is prohibited by inherited parent restrictions.");
		}
		if (
			!context.tools.includes(name) ||
			(clientCapability !== undefined && context.clientOnlyCapabilities?.includes(clientCapability) === true) ||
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
