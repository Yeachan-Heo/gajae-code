/**
 * `/fresh-audit`: one-shot, isolated `critic` premise audit over a
 * runtime-built evidence bundle, persisted as a session artifact.
 *
 * Isolation is enforced here rather than trusted to any agent definition: the
 * critic is the bundled role with a trusted premise-audit system prompt, run
 * as a fresh, non-resumed subagent with no forked parent context, no context
 * files, no IRC, no network tools, no shell, and file tools confined to the
 * workspace. The git working-tree state reaches it only through the bundle,
 * collected with repository helpers and lazy fetching disabled.
 */
import * as path from "node:path";
import { prompt, Snowflake } from "@gajae-code/utils";
import { isAuthenticatedOrKeyless } from "../config/model-auth";
import {
	formatModelString,
	isExplicitProviderModelSelector,
	resolveAgentModelPatterns,
	resolveSelector,
	splitSelectorThinkingSuffix,
} from "../config/model-resolver";
import premiseAuditTemplate from "../prompts/system/fresh-audit-premise-audit.md" with { type: "text" };
import premiseAuditSystemPrompt from "../prompts/system/fresh-audit-premise-audit-system.md" with { type: "text" };
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import type { ArtifactManager } from "../session/artifacts";
import { publishManagedFileNoReplaceSync } from "../session/internal/managed-session-storage";
import type { SessionArtifactPublication, SessionEntry } from "../session/session-manager";
import { DEFAULT_ARTIFACT_MAX_BYTES } from "../session/streaming-output";
import { getBundledAgent } from "../task/agents";
import { type ExecutorOptions, runSubprocess } from "../task/executor";
import type { AgentDefinition, ModelSubstitutionWarning, SingleResult } from "../task/types";
import {
	collectEvidenceBundle,
	evidenceHashFromSections,
	FRESH_AUDIT_ENTRY_TYPE,
	type FreshAuditEntryData,
	type FreshAuditEvidenceBundle,
	type FreshAuditImageRef,
	type FreshAuditImageStore,
	findPriorAuditEntry,
	hashEvidenceBundle,
	redactStrings,
} from "./evidence";
import { recordedRestartSeeds } from "./seed-provenance";
import { freshAuditWorkspaceGuard } from "./workspace-guard";

export const FRESH_AUDIT_RECORD_SCHEMA = "gjc.fresh_audit.v1";
export const FRESH_AUDIT_ARTIFACT_TYPE = "fresh-audit";
/** Artifact type of a persisted inline request image (base64 payload). */
export const FRESH_AUDIT_IMAGE_ARTIFACT_TYPE = "fresh-audit-image";
export const FRESH_AUDIT_ROLE = "critic";
export const FRESH_AUDIT_MODE = "premise-audit";
export const FRESH_AUDIT_SHARED_MESSAGE_TYPE = "fresh-audit-shared";

export type FreshAuditVerdictToken = "OKAY" | "ITERATE" | "REJECT";

export interface FreshAuditVerdict {
	verdict: FreshAuditVerdictToken;
	goal: string;
	premise_assessment: string;
	hidden_assumptions: string[];
	goal_mismatches: string[];
	alternative_strategy: string;
	repeats_prior_audit: boolean;
	evidence_refs: string[];
}

/** JTD schema the critic must satisfy through `yield`. */
export const FRESH_AUDIT_OUTPUT_SCHEMA = {
	properties: {
		verdict: { enum: ["OKAY", "ITERATE", "REJECT"] },
		goal: { type: "string" },
		premise_assessment: { type: "string" },
		hidden_assumptions: { elements: { type: "string" } },
		goal_mismatches: { elements: { type: "string" } },
		alternative_strategy: { type: "string" },
		repeats_prior_audit: { type: "boolean" },
		evidence_refs: { elements: { type: "string" } },
	},
} as const;

/**
 * Tools the isolated audit may use. Allowlist, not denylist: a critic
 * definition can never re-enable write tools, IRC, or spawning. `lsp` is
 * excluded because its rename and code actions apply edits; `web_search`
 * because the audit verifies local evidence and must not reach the network;
 * `bash` because even read-only git commands run repository-configured
 * helpers (fsmonitor, diff drivers) and can lazily fetch from a remote.
 */
// No `ast_grep`: its native scan always applies ignore files, which may be symlinks out of the workspace.
export const FRESH_AUDIT_TOOLS: readonly string[] = ["read", "search", "find", "yield"];

export interface FreshAuditRecord {
	schema: typeof FRESH_AUDIT_RECORD_SCHEMA;
	createdAt: string;
	sourceSessionId: string;
	role: typeof FRESH_AUDIT_ROLE;
	mode: typeof FRESH_AUDIT_MODE;
	/** Requested selector chain, effective provider/model, and any substitution the executor reported. */
	model: { requested: string[]; effective?: string; substitution?: ModelSubstitutionWarning };
	/** Integrity hash of the full canonical bundle (includes session, focus, and prior-audit metadata). */
	bundleHash: string;
	/** Hash of the evidence sections only; equal across retries, models, and sessions for the same evidence. */
	evidenceHash: string;
	bundle: FreshAuditEvidenceBundle;
	verdict: FreshAuditVerdict;
	/** Exact structured output returned by the critic. */
	criticOutput: string;
	priorAudit?: { artifact: string; bundleHash: string };
}

export interface FreshAuditResult {
	artifact: string;
	record: FreshAuditRecord;
}

export type FreshAuditCommand =
	| { kind: "audit"; model?: string; focus?: string }
	| { kind: "restart"; artifact?: string }
	| { kind: "error"; message: string };

export const FRESH_AUDIT_USAGE =
	"Usage: /fresh-audit [--model <pattern>] [focus text] | /fresh-audit restart [artifact://<id>]";

/** Parse `/fresh-audit` arguments. Leading flags are options; the rest is verbatim user focus. */
export function parseFreshAuditArgs(raw: string): FreshAuditCommand {
	let rest = raw.trim();
	// Only `restart` alone or `restart artifact://…` is the restart verb; anything else is focus text.
	const restartMatch = /^restart(?:\s+(artifact:\/\/\S*))?$/.exec(rest);
	if (restartMatch) {
		const artifact = restartMatch[1];
		if (artifact !== undefined && !/^artifact:\/\/\d+$/.test(artifact)) {
			return { kind: "error", message: `Invalid audit artifact reference: ${artifact}. ${FRESH_AUDIT_USAGE}` };
		}
		return artifact ? { kind: "restart", artifact } : { kind: "restart" };
	}
	let model: string | undefined;
	while (rest.startsWith("--")) {
		const match = /^--([a-z-]+)(?:=(\S*)|\s+(\S+))?/.exec(rest);
		if (match?.[1] !== "model") {
			const flag = match ? `--${match[1]}` : rest.split(/\s+/)[0];
			return { kind: "error", message: `Unknown option ${flag}. ${FRESH_AUDIT_USAGE}` };
		}
		if (model !== undefined) return { kind: "error", message: `--model given more than once. ${FRESH_AUDIT_USAGE}` };
		const value = match[2] ?? match[3];
		if (!value || value.startsWith("--")) {
			return { kind: "error", message: `--model requires a model pattern. ${FRESH_AUDIT_USAGE}` };
		}
		model = value;
		rest = rest.slice(match[0].length).trimStart();
	}
	const focus = rest.trim();
	return { kind: "audit", ...(model ? { model } : {}), ...(focus ? { focus } : {}) };
}

/**
 * Clone the critic definition with runtime-enforced isolation: the trusted
 * premise-audit system prompt in place of the role's plan-review prompt, no
 * fork context, no spawning, and an allowlisted read-only tool set without a
 * shell, whatever the definition declares. A definition without `tools` gets
 * the full allowlist.
 */
export function isolateCriticForPremiseAudit(critic: AgentDefinition): AgentDefinition {
	const tools = (critic.tools ?? FRESH_AUDIT_TOOLS).filter(tool => FRESH_AUDIT_TOOLS.includes(tool));
	// The structured verdict is returned through `yield`; keep it even if a definition omits it.
	if (!tools.includes("yield")) tools.push("yield");
	if (tools.length === 1) {
		throw new Error("The critic agent exposes no read-only tools; the premise audit cannot run.");
	}
	return {
		...critic,
		systemPrompt: premiseAuditSystemPrompt,
		tools,
		spawns: undefined,
		forkContext: "forbidden",
		bashAllowedPrefixes: undefined,
	};
}

/**
 * JSON for a tagged prompt block. `<` and `>` only occur inside JSON strings,
 * so writing them as `\u003c` / `\u003e` keeps the value identical while no
 * workspace or session text can spell a closing tag and leave its block.
 */
function encodeForTaggedBlock(value: unknown, indent?: number): string {
	return JSON.stringify(value, null, indent).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

export function renderPremiseAuditAssignment(
	bundle: FreshAuditEvidenceBundle,
	bundleHash: string,
	userFocus?: string,
	imageCount = 0,
): string {
	return prompt.render(premiseAuditTemplate, {
		bundle: encodeForTaggedBlock(bundle, 2),
		bundleHash,
		userFocus: userFocus ? encodeForTaggedBlock(userFocus) : "",
		imageCount,
		unverifiedSeeds: bundle.userRequests.unverifiedSeeds ?? 0,
		omittedRequests: bundle.userRequests.omitted,
		excludedSubmodules: bundle.workspace.kind === "git" && !!bundle.workspace.excludedSubmodules?.length,
	});
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

/** Validate the critic's structured output; anything else is a failed audit. */
export function parseFreshAuditVerdict(output: string): FreshAuditVerdict {
	let parsed: unknown;
	try {
		parsed = JSON.parse(output);
	} catch {
		throw new Error("Fresh audit critic did not return structured output.");
	}
	const value = parsed as Partial<FreshAuditVerdict> | null;
	if (
		!value ||
		typeof value !== "object" ||
		(value.verdict !== "OKAY" && value.verdict !== "ITERATE" && value.verdict !== "REJECT") ||
		typeof value.goal !== "string" ||
		typeof value.premise_assessment !== "string" ||
		!isStringArray(value.hidden_assumptions) ||
		!isStringArray(value.goal_mismatches) ||
		typeof value.alternative_strategy !== "string" ||
		typeof value.repeats_prior_audit !== "boolean" ||
		!isStringArray(value.evidence_refs)
	) {
		throw new Error("Fresh audit critic output does not match the premise-audit contract.");
	}
	return value as FreshAuditVerdict;
}

export type CriticRunner = (options: ExecutorOptions) => Promise<SingleResult>;

export interface RunFreshAuditOptions {
	model?: string;
	focus?: string;
	signal?: AbortSignal;
	/** Test seam; defaults to the task executor. */
	runCritic?: CriticRunner;
	/** Test seam; defaults to the bundled critic. */
	resolveCritic?: () => Promise<AgentDefinition>;
	now?: () => Date;
}

/**
 * The trusted bundled critic. Project and user `critic.md` overrides are not
 * consulted: their instructions would steer the audit of the project's own work.
 */
async function bundledCritic(): Promise<AgentDefinition> {
	const critic = getBundledAgent(FRESH_AUDIT_ROLE);
	if (!critic) throw new Error("The critic agent is unavailable.");
	return critic;
}

/**
 * The session and branch an audit or restart started on; persistence is
 * refused once the session changes or the branch no longer contains `leafId`.
 */
export interface FreshAuditSessionIdentity {
	sessionId: string;
	sessionFile: string | undefined;
	leafId: string | undefined;
}

/**
 * The durable session-manager id. `session.sessionId` is the provider-facing id, which an SDK
 * session may set apart; workflow state, restart cleanup, and seed provenance are keyed by this one.
 */
export function durableSessionId(session: AgentSession): string {
	return session.sessionManager.getSessionId();
}

export function captureFreshAuditSessionIdentity(session: AgentSession): FreshAuditSessionIdentity {
	return {
		sessionId: durableSessionId(session),
		sessionFile: session.sessionFile,
		leafId: session.sessionManager.getLeafEntry()?.id,
	};
}

export function assertFreshAuditSessionIdentity(session: AgentSession, identity: FreshAuditSessionIdentity): void {
	const sessionId = durableSessionId(session);
	if (sessionId !== identity.sessionId || session.sessionFile !== identity.sessionFile) {
		throw new Error(
			`The session changed from ${identity.sessionId} to ${sessionId} during the fresh audit; nothing was persisted.`,
		);
	}
	// Later entries on the same branch are fine; navigating to another branch is not.
	const { leafId } = identity;
	if (leafId !== undefined && !session.sessionManager.getBranch().some(entry => entry.id === leafId)) {
		throw new Error(
			`The session moved to another branch during the fresh audit (entry ${leafId} is no longer on it); nothing was persisted.`,
		);
	}
}

/**
 * Request-image storage in `session`'s artifact store. Writes go through a
 * publication captured now, so they fail instead of landing in another
 * session after a switch.
 */
export function freshAuditImageStore(session: AgentSession): FreshAuditImageStore {
	return requestImageStore(session, session.sessionManager.captureArtifactPublication());
}

function requestImageStore(session: AgentSession, publish: SessionArtifactPublication): FreshAuditImageStore {
	return {
		async save(data) {
			const size = Buffer.byteLength(data, "utf8");
			if (size > DEFAULT_ARTIFACT_MAX_BYTES) {
				throw new Error(
					`An inline request image is too large to persist (${size} base64 bytes, limit ${DEFAULT_ARTIFACT_MAX_BYTES}).`,
				);
			}
			const id = await publish(data, FRESH_AUDIT_IMAGE_ARTIFACT_TYPE);
			if (id === undefined)
				throw new Error("Session artifacts are unavailable; request images cannot be persisted.");
			return `artifact://${id}`;
		},
		async load(artifact) {
			const match = /^artifact:\/\/(\d+)$/.exec(artifact);
			if (!match) return undefined;
			const artifactPath = await session.sessionManager.getArtifactPath(match[1]);
			return artifactPath ? await Bun.file(artifactPath).text() : undefined;
		},
	};
}

/** Image refs of the branch's latest audit, so a repeat audit does not store the same images again. */
async function priorAuditImages(
	session: AgentSession,
	entries: readonly SessionEntry[],
): Promise<FreshAuditImageRef[]> {
	const prior = findPriorAuditEntry(entries);
	if (!prior) return [];
	try {
		const record = await loadFreshAuditRecord(session, prior.artifact);
		return record.bundle.userRequests.entries.flatMap(request => request.images ?? []);
	} catch {
		// An unreadable prior record only means the images are stored again.
		return [];
	}
}

function criticModelPatterns(session: AgentSession, critic: AgentDefinition): string[] {
	const active = session.model ? formatModelString(session.model) : undefined;
	return resolveAgentModelPatterns({
		settingsOverride: session.getAgentModelOverrides()[FRESH_AUDIT_ROLE],
		agentModel: critic.model,
		settings: session.settings,
		activeModelPattern: active,
		fallbackModelPattern: active,
	});
}

async function resolveExplicitAuditModel(session: AgentSession, selector: string, signal?: AbortSignal) {
	const { modelRegistry, credentialSessionId } = session;
	const catalog = modelRegistry.getAll(credentialSessionId);
	const input = selector.trim();
	const matches = (value: string) => {
		if (!value) return [];
		const lower = value.toLowerCase();
		const qualified = catalog.filter(model => formatModelString(model).toLowerCase() === lower);
		if (qualified.length) return qualified;
		const bare = !value.includes("/") ? catalog.filter(model => model.id.toLowerCase() === lower) : [];
		if (bare.length) return bare;
		// The ordinary resolver ranks matches. Check candidates individually instead so no
		// preference, authentication filter, or sticky variant can hide ambiguity.
		return catalog.filter(model => {
			const candidate = resolveSelector(value, [model], {
				allowInvalidThinkingSelectorFallback: false,
				modelRegistry,
				credentialSessionId,
			});
			return (
				candidate.model !== undefined &&
				!candidate.explicitThinkingLevel &&
				formatModelString(candidate.model) === formatModelString(model)
			);
		});
	};
	let candidates = matches(input);
	const suffix = splitSelectorThinkingSuffix(input);
	const thinkingLevel = candidates.length === 0 ? suffix.thinkingLevel : undefined;
	if (thinkingLevel) candidates = matches(suffix.selector);
	const [model] = candidates;
	if (!model) throw new Error(`Unknown fresh audit model "${selector}"; specify a concrete provider/model.`);
	if (candidates.length !== 1) {
		throw new Error(`Ambiguous fresh audit model "${selector}"; specify a concrete provider/model.`);
	}
	const effective = formatModelString(model);
	if (!isExplicitProviderModelSelector(effective)) {
		throw new Error(`Fresh audit model "${selector}" does not resolve to a concrete provider/model.`);
	}
	if (
		!modelRegistry.getAvailable(credentialSessionId).some(candidate => formatModelString(candidate) === effective) ||
		!isAuthenticatedOrKeyless(await modelRegistry.getApiKey(model, credentialSessionId, { signal }))
	) {
		throw new Error(`Fresh audit model ${effective} is disabled or has no working authentication.`);
	}
	return { effective, thinkingLevel };
}

function assertAuditNotCancelled(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Fresh audit cancelled.");
}

// Allocate only opaque ids during evidence collection. No request image or verdict can be
// read from the artifact store until we have checked the audited branch at the commit point.
class FreshAuditArtifactStage {
	#manager?: ArtifactManager;
	#artifacts = new Map<string, string>();

	constructor(
		private readonly session: AgentSession,
		private readonly identity: FreshAuditSessionIdentity,
		private readonly signal?: AbortSignal,
		private readonly assertCurrent?: () => void,
	) {}

	#check(): void {
		assertAuditNotCancelled(this.signal);
		assertFreshAuditSessionIdentity(this.session, this.identity);
		this.assertCurrent?.();
		if (this.#manager && !this.session.sessionManager.isArtifactManagerAuthorized(this.#manager)) {
			throw new Error("Session artifact continuation is no longer authorized.");
		}
		this.#manager?.assertManagedBinding();
	}

	async reserve(content: string, type: string): Promise<string> {
		this.#check();
		if (Buffer.byteLength(content, "utf8") > DEFAULT_ARTIFACT_MAX_BYTES) {
			throw new Error(`The ${type} artifact exceeds the session artifact size limit.`);
		}
		this.#manager ??= (await this.session.sessionManager.ensureArtifactManager()) ?? undefined;
		const manager = this.#manager;
		if (!manager) throw new Error("Session artifacts are unavailable; the fresh audit was not persisted.");
		const { id } = await manager.allocatePath(type);
		this.#artifacts.set(`${id}.${type}.log`, content);
		return id;
	}

	async commit(entry: FreshAuditEntryData): Promise<void> {
		const manager = this.#manager;
		if (!manager) throw new Error("No fresh audit artifacts were reserved.");
		// Reservation awaited filesystem I/O; re-check the branch and signal at publication.
		this.#check();
		const sessionManager = this.session.sessionManager;
		const store = manager.getManagedStore();
		const published: string[] = [];
		try {
			// No await between the identity check, file publication and transcript append.
			for (const [name, content] of this.#artifacts) {
				const bytes = Buffer.from(content, "utf8");
				if (store) store.publishNoReplaceSync(name, bytes);
				else publishManagedFileNoReplaceSync(path.join(manager.dir, name), bytes);
				published.push(name);
			}
			sessionManager.appendCustomEntry(FRESH_AUDIT_ENTRY_TYPE, entry);
		} catch (error) {
			// A transcript append can throw yet retain the entry after an uncertain managed write.
			// Do not leave that entry pointing at an artifact we deleted.
			const leaf = sessionManager.getLeafEntry();
			if (
				leaf?.type === "custom" &&
				leaf.customType === FRESH_AUDIT_ENTRY_TYPE &&
				(leaf.data as FreshAuditEntryData | undefined)?.artifact === entry.artifact
			) {
				throw new Error(
					`Fresh audit ${entry.artifact} was retained, but transcript persistence could not be confirmed.`,
					{
						cause: error,
					},
				);
			}
			const removed = await Promise.all(published.map(name => manager.removeNamedBestEffort(name)));
			if (removed.some(ok => !ok)) {
				throw new Error("Fresh audit publication failed and could not be rolled back.", { cause: error });
			}
			throw error;
		}
	}
}

const runningFreshAudits = new WeakSet<AgentSession>();

export function isFreshAuditRunning(session: AgentSession): boolean {
	return runningFreshAudits.has(session);
}

/**
 * Run one isolated premise audit for the session's current branch, persist it
 * as `artifact://<id>`, and record a `fresh-audit` custom entry (not model
 * context) so later audits can detect repeats. The parent session's model,
 * messages, and queues are never touched.
 */
export async function runFreshAudit(
	session: AgentSession,
	options: RunFreshAuditOptions = {},
): Promise<FreshAuditResult> {
	if (isFreshAuditRunning(session)) throw new Error("A fresh audit is already running in this session.");
	if (session.isStreaming) {
		throw new Error(
			"Cannot run /fresh-audit while a response is streaming; wait for it to finish or abort it first.",
		);
	}
	runningFreshAudits.add(session);
	try {
		return await runAdmittedFreshAudit(session, options);
	} finally {
		runningFreshAudits.delete(session);
	}
}

async function runAdmittedFreshAudit(session: AgentSession, options: RunFreshAuditOptions): Promise<FreshAuditResult> {
	const sessionManager = session.sessionManager;
	const cwd = sessionManager.getCwd();
	const identity = captureFreshAuditSessionIdentity(session);
	const sessionId = identity.sessionId;
	const entries = sessionManager.getBranch();
	assertAuditNotCancelled(options.signal);
	const explicit =
		options.model === undefined ? undefined : await resolveExplicitAuditModel(session, options.model, options.signal);
	assertAuditNotCancelled(options.signal);
	assertFreshAuditSessionIdentity(session, identity);
	const stage = new FreshAuditArtifactStage(session, identity, options.signal);
	// Mask configured secrets before the evidence is bounded or JSON-encoded; the model-boundary
	// obfuscation only matches literal values, so it misses a secret once it is escaped or cut.
	const obfuscator = session.secretObfuscator;
	const redact = obfuscator?.hasSecrets() ? (text: string) => obfuscator.obfuscate(text) : undefined;
	const { bundle, bundleHash, evidenceHash, attachments } = await collectEvidenceBundle({
		sessionId,
		cwd,
		entries,
		images: requestImageStore(session, (content, type) => stage.reserve(content, type)),
		knownImages: await priorAuditImages(session, entries),
		userFocus: options.focus,
		recordedSeeds: await recordedRestartSeeds(cwd, entries),
		...(redact ? { redact } : {}),
		signal: options.signal,
	});
	if (bundle.userRequests.entries.length === 0) {
		throw new Error("Nothing to audit yet (no user request in this session).");
	}

	const critic = isolateCriticForPremiseAudit(await (options.resolveCritic ?? bundledCritic)());
	const modelPatterns = explicit ? [explicit.effective] : criticModelPatterns(session, critic);
	const assignment = renderPremiseAuditAssignment(bundle, bundleHash, bundle.userFocus, attachments.length);
	const runCritic = options.runCritic ?? runSubprocess;
	const planModeState = session.getPlanModeState();
	assertAuditNotCancelled(options.signal);
	assertFreshAuditSessionIdentity(session, identity);
	if (attachments.length > 0 && session.settings.get("images.blockImages")) {
		throw new Error("Fresh audit cannot read the request images while images.blockImages is enabled.");
	}
	// Masking rewrites text only; an image showing a configured secret would reach the critic's provider as is.
	if (attachments.length > 0 && redact) {
		throw new Error(
			"Fresh audit cannot send the request images to the critic while configured secrets are masked: masking does not apply to images.",
		);
	}
	const result = await runCritic({
		cwd,
		agent: critic,
		task: assignment,
		assignment,
		description: "Fresh audit (premise-audit)",
		index: 0,
		id: `FreshAudit-${Snowflake.next()}`,
		runMode: "initial",
		modelOverride: modelPatterns,
		...(explicit
			? { requiredModel: explicit.effective }
			: { parentActiveModelPattern: session.model ? formatModelString(session.model) : undefined }),
		parentSessionId: sessionId,
		parentCredentialSessionId: session.credentialSessionId,
		thinkingLevel: explicit?.thinkingLevel ?? critic.thinkingLevel,
		outputSchema: FRESH_AUDIT_OUTPUT_SCHEMA,
		taskDepth: session.taskDepth,
		sessionFile: null,
		ircAvailable: false,
		// Project instruction files, skills, prompt templates, rules, extensions, and plugin role
		// additions are workspace-controlled; the trusted premise-audit prompt and the evidence
		// bundle are the whole context.
		contextFiles: [],
		skills: [],
		promptTemplates: [],
		trustedPromptOnly: true,
		extensions: [freshAuditWorkspaceGuard(cwd)],
		// The guard checks each path the critic names, not every entry a recursive find walks; a
		// workspace symlink to a network share must not be stat'ed through.
		findSkipsSymlinks: true,
		// The walker opens ignore files (and the repository's and global ones) before any path check.
		skipIgnoreFiles: true,
		// An explicit empty tree: the child neither scans the workspace at startup nor lazily, a scan
		// that opens ignore files (a root `.gitignore` symlink could lead outside) before any guard.
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		...(attachments.length > 0 ? { taskImages: attachments } : {}),
		// Images the critic's tools return are not masked either.
		...(redact ? { blockImages: true } : {}),
		// A private registry keeps the critic out of the process-wide IRC roster, so no
		// live agent (including the audited one) can message or list it.
		agentRegistry: new AgentRegistry(),
		sdkPermissionMode: session.sdkPermissionMode,
		sdkPermissionProvider: session.getSdkPermissionProvider(),
		clientBridge: session.clientBridge,
		...(planModeState?.enabled && planModeState.planFilePath ? { planModeState } : {}),
		signal: options.signal,
		settings: session.settings,
		modelRegistry: session.modelRegistry,
		agentDir: session.getSessionAgentDir(),
		inheritedServiceTier: session.serviceTier,
	});
	// The executor can return a successful yield even when cancellation arrived during teardown.
	assertAuditNotCancelled(options.signal);
	if (result.aborted) throw new Error(`Fresh audit cancelled: ${result.abortReason ?? "aborted"}`);
	if (result.exitCode !== 0) {
		throw new Error(`Fresh audit critic failed: ${result.error ?? result.stderr ?? `exit ${result.exitCode}`}`);
	}
	const effectiveModel = result.effectiveModel ?? result.modelSubstitutionWarning?.effective ?? explicit?.effective;
	// `--model` pins the critic: a verdict from any other model, even one the provider reports after a
	// successful reply, is not the audit the user asked for.
	if (explicit && (result.modelSubstitutionWarning || effectiveModel !== explicit.effective)) {
		throw new Error(
			`Fresh audit critic ran on ${result.modelSubstitutionWarning?.effective ?? effectiveModel ?? "an unreported model"}, not the pinned ${explicit.effective}; the verdict was discarded.`,
		);
	}
	if (!effectiveModel && !options.runCritic) throw new Error("Fresh audit critic did not report its effective model.");
	// The critic's own session unmasks what its tools read, so its output is masked again before it is
	// stored, string by string: in the raw JSON an escaped or multiline secret no longer matches.
	const parsed = parseFreshAuditVerdict(result.output);
	const verdict = redact ? redactStrings(parsed, redact, false) : parsed;
	const criticOutput = redact
		? JSON.stringify(redactStrings(JSON.parse(result.output) as unknown, redact, false))
		: result.output;

	const record: FreshAuditRecord = {
		schema: FRESH_AUDIT_RECORD_SCHEMA,
		createdAt: (options.now?.() ?? new Date()).toISOString(),
		sourceSessionId: sessionId,
		role: FRESH_AUDIT_ROLE,
		mode: FRESH_AUDIT_MODE,
		model: {
			requested: options.model === undefined ? modelPatterns : [options.model],
			...(effectiveModel ? { effective: effectiveModel } : {}),
			...(result.modelSubstitutionWarning ? { substitution: result.modelSubstitutionWarning } : {}),
		},
		bundleHash,
		evidenceHash,
		bundle,
		verdict,
		criticOutput,
		...(bundle.priorAudit
			? { priorAudit: { artifact: bundle.priorAudit.artifact, bundleHash: bundle.priorAudit.bundleHash } }
			: {}),
	};
	const artifact = await publishFreshAuditRecord(record, stage);
	return { artifact, record };
}

export function serializeFreshAuditRecord(record: FreshAuditRecord): string {
	return `${JSON.stringify(record, null, 2)}\n`;
}

/**
 * Save the record in `identity`'s session artifact store and append the
 * `fresh-audit` custom entry used for audit-on-audit detection. Refuses when
 * the live session is no longer `identity`.
 */
export async function persistFreshAuditRecord(
	session: AgentSession,
	record: FreshAuditRecord,
	options: {
		identity: FreshAuditSessionIdentity;
		copiedFrom?: FreshAuditEntryData["copiedFrom"];
		assertCurrent?: () => void;
	},
): Promise<string> {
	const { identity, copiedFrom, assertCurrent } = options;
	return publishFreshAuditRecord(
		record,
		new FreshAuditArtifactStage(session, identity, undefined, assertCurrent),
		copiedFrom,
	);
}

async function publishFreshAuditRecord(
	record: FreshAuditRecord,
	stage: FreshAuditArtifactStage,
	copiedFrom?: FreshAuditEntryData["copiedFrom"],
): Promise<string> {
	const id = await stage.reserve(serializeFreshAuditRecord(record), FRESH_AUDIT_ARTIFACT_TYPE);
	const artifact = `artifact://${id}`;
	const entry: FreshAuditEntryData = {
		artifact,
		bundleHash: record.bundleHash,
		verdict: record.verdict.verdict,
		createdAt: record.createdAt,
		sectionHashes: record.bundle.sectionHashes,
		traceTotal: record.bundle.trace.total,
		...(copiedFrom ? { copiedFrom } : {}),
	};
	await stage.commit(entry);
	return artifact;
}

/**
 * Load and verify a persisted audit record from the current session's
 * artifact store. The recomputed bundle hash must match the stored one.
 */
export async function loadFreshAuditRecord(session: AgentSession, artifact: string): Promise<FreshAuditRecord> {
	const match = /^artifact:\/\/(\d+)$/.exec(artifact);
	if (!match) throw new Error(`Invalid audit artifact reference: ${artifact}`);
	const artifactPath = await session.sessionManager.getArtifactPath(match[1]);
	if (!artifactPath) throw new Error(`${artifact} not found in this session.`);
	let record: FreshAuditRecord;
	try {
		record = JSON.parse(await Bun.file(artifactPath).text()) as FreshAuditRecord;
	} catch {
		throw new Error(`${artifact} is not a fresh-audit record.`);
	}
	if (record?.schema !== FRESH_AUDIT_RECORD_SCHEMA || !record.bundle || typeof record.bundleHash !== "string") {
		throw new Error(`${artifact} is not a fresh-audit record.`);
	}
	if (
		hashEvidenceBundle(record.bundle) !== record.bundleHash ||
		evidenceHashFromSections(record.bundle.sectionHashes) !== record.evidenceHash
	) {
		throw new Error(`${artifact} failed its evidence hash check.`);
	}
	return record;
}

/** User-facing rendering of a persisted audit. */
export function renderFreshAuditMarkdown(result: FreshAuditResult): string {
	const { record, artifact } = result;
	const verdict = record.verdict;
	const model = record.model.effective ?? record.model.substitution?.effective;
	const list = (items: string[]) => (items.length > 0 ? items.map(item => `- ${item}`).join("\n") : "- None");
	const lines = [
		`**Verdict: ${verdict.verdict}** (isolated critic, premise-audit)`,
		"",
		`Artifact: \`${artifact}\` (evidence sha256 \`${record.evidenceHash.slice(0, 16)}\`)`,
		model
			? `Model: ${model}${record.model.substitution ? ` (substituted for ${record.model.substitution.requested})` : ""}`
			: `Model chain: ${record.model.requested.join(" > ")}`,
	];
	const unverified = record.bundle.userRequests.unverifiedSeeds;
	const workspace = record.bundle.workspace;
	if (workspace.kind === "git_error") lines.push(`No git evidence: ${workspace.message}`);
	if (workspace.kind === "git" && workspace.excludedSubmodules?.length) {
		const count = workspace.excludedSubmodules.length + (workspace.excludedSubmodulesOmitted ?? 0);
		lines.push(
			`Incomplete git evidence: uncommitted changes inside ${count} submodule working ${count === 1 ? "tree" : "trees"} are not included. See the audit artifact for paths.`,
		);
	}
	if (unverified) {
		lines.push(
			`Incomplete: ${unverified} restart seed message(s) lacked verifiable provenance or appeared out of order, so the original requests they carried are not in this audit.`,
		);
	}
	const omitted = record.bundle.userRequests.omitted;
	if (omitted > 0) {
		lines.push(
			`Omitted: ${omitted} middle user request(s) were left out for size, here or by an audit this session was restarted from.`,
		);
	}
	if (record.bundle.priorAudit) {
		const prior = record.bundle.priorAudit;
		lines.push(
			`Prior audit: \`${prior.artifact}\` (${prior.verdict}); evidence ${prior.delta.evidenceChanged ? `changed in ${prior.delta.changedSections.join(", ")}` : "unchanged"}, ${prior.delta.newTraceEntries} new trace entries${verdict.repeats_prior_audit ? "; critic flags this as a repeat without meaningful progress" : ""}`,
		);
	}
	lines.push(
		"",
		"**Goal (from verbatim user requests)**",
		verdict.goal,
		"",
		"**Premise assessment**",
		verdict.premise_assessment,
		"",
		"**Hidden assumptions**",
		list(verdict.hidden_assumptions),
		"",
		"**Goal mismatches**",
		list(verdict.goal_mismatches),
		"",
		"**Alternative strategy**",
		verdict.alternative_strategy || "None",
		"",
		"**Evidence**",
		list(verdict.evidence_refs),
	);
	return lines.join("\n");
}
