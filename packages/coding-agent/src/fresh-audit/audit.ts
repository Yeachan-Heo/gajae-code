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
import { prompt, Snowflake } from "@gajae-code/utils";
import { formatModelString, resolveAgentModelPatterns } from "../config/model-resolver";
import premiseAuditTemplate from "../prompts/system/fresh-audit-premise-audit.md" with { type: "text" };
import premiseAuditSystemPrompt from "../prompts/system/fresh-audit-premise-audit-system.md" with { type: "text" };
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import type { SessionEntry } from "../session/session-manager";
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
	/** Model selector chain handed to the critic, plus any auth substitution the executor reported. */
	model: { requested: string[]; substitution?: ModelSubstitutionWarning };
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
	const publish = session.sessionManager.captureArtifactPublication();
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

function criticModelPatterns(session: AgentSession, critic: AgentDefinition, explicit?: string): string[] {
	if (explicit) return [explicit];
	const active = session.model ? formatModelString(session.model) : undefined;
	return resolveAgentModelPatterns({
		settingsOverride: session.getAgentModelOverrides()[FRESH_AUDIT_ROLE],
		agentModel: critic.model,
		settings: session.settings,
		activeModelPattern: active,
		fallbackModelPattern: active,
	});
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
	if (session.isStreaming) {
		throw new Error(
			"Cannot run /fresh-audit while a response is streaming; wait for it to finish or abort it first.",
		);
	}
	const sessionManager = session.sessionManager;
	const cwd = sessionManager.getCwd();
	const identity = captureFreshAuditSessionIdentity(session);
	const sessionId = identity.sessionId;
	const entries = sessionManager.getBranch();
	// Mask configured secrets before the evidence is bounded or JSON-encoded; the model-boundary
	// obfuscation only matches literal values, so it misses a secret once it is escaped or cut.
	const obfuscator = session.secretObfuscator;
	const redact = obfuscator?.hasSecrets() ? (text: string) => obfuscator.obfuscate(text) : undefined;
	const { bundle, bundleHash, evidenceHash, attachments } = await collectEvidenceBundle({
		sessionId,
		cwd,
		entries,
		images: freshAuditImageStore(session),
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
	const modelPatterns = criticModelPatterns(session, critic, options.model);
	const assignment = renderPremiseAuditAssignment(bundle, bundleHash, bundle.userFocus, attachments.length);
	const runCritic = options.runCritic ?? runSubprocess;
	const planModeState = session.getPlanModeState();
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
		parentActiveModelPattern: session.model ? formatModelString(session.model) : undefined,
		parentSessionId: sessionId,
		parentCredentialSessionId: session.credentialSessionId,
		thinkingLevel: critic.thinkingLevel,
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
	if (result.aborted) throw new Error(`Fresh audit cancelled: ${result.abortReason ?? "aborted"}`);
	if (result.exitCode !== 0) {
		throw new Error(`Fresh audit critic failed: ${result.error ?? result.stderr ?? `exit ${result.exitCode}`}`);
	}
	// The critic's own session unmasks what its tools read, so its output is masked again before it is
	// stored, string by string: in the raw JSON an escaped or multiline secret no longer matches.
	const parsed = parseFreshAuditVerdict(result.output);
	const verdict = redact ? redactStrings(parsed, redact) : parsed;
	const criticOutput = redact
		? JSON.stringify(redactStrings(JSON.parse(result.output) as unknown, redact))
		: result.output;

	const record: FreshAuditRecord = {
		schema: FRESH_AUDIT_RECORD_SCHEMA,
		createdAt: (options.now?.() ?? new Date()).toISOString(),
		sourceSessionId: sessionId,
		role: FRESH_AUDIT_ROLE,
		mode: FRESH_AUDIT_MODE,
		model: {
			requested: modelPatterns,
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
	const artifact = await persistFreshAuditRecord(session, record, { identity });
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
	options: { identity: FreshAuditSessionIdentity; copiedFrom?: FreshAuditEntryData["copiedFrom"] },
): Promise<string> {
	const { identity, copiedFrom } = options;
	assertFreshAuditSessionIdentity(session, identity);
	const id = await session.sessionManager.saveArtifact(serializeFreshAuditRecord(record), FRESH_AUDIT_ARTIFACT_TYPE);
	if (id === undefined) throw new Error("Session artifacts are unavailable; the fresh audit was not persisted.");
	assertFreshAuditSessionIdentity(session, identity);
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
	session.sessionManager.appendCustomEntry(FRESH_AUDIT_ENTRY_TYPE, entry);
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
	const list = (items: string[]) => (items.length > 0 ? items.map(item => `- ${item}`).join("\n") : "- None");
	const lines = [
		`**Verdict: ${verdict.verdict}** (isolated critic, premise-audit)`,
		"",
		`Artifact: \`${artifact}\` (evidence sha256 \`${record.evidenceHash.slice(0, 16)}\`)`,
		record.model.substitution
			? `Model: ${record.model.substitution.effective} (substituted for ${record.model.substitution.requested})`
			: `Model chain: ${record.model.requested.join(" > ")}`,
	];
	const unverified = record.bundle.userRequests.unverifiedSeeds;
	if (unverified) {
		lines.push(
			`Incomplete: ${unverified} restart seed message(s) in this session could not be verified (the record a restart wrote for each was removed, moved, or never written), so the original requests they carried are not in this audit.`,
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
