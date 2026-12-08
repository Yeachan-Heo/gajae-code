/**
 * `/fresh-audit`: one-shot, isolated `critic` premise audit over a
 * runtime-built evidence bundle, persisted as a session artifact.
 *
 * Isolation is enforced here rather than trusted to the agent definition: the
 * critic runs as a fresh, non-resumed subagent with no forked parent context,
 * no parent context file, no IRC, and a read-only bash allowlist.
 */
import { prompt } from "@gajae-code/utils";
import { formatModelString, resolveAgentModelPatterns } from "../config/model-resolver";
import premiseAuditTemplate from "../prompts/system/fresh-audit-premise-audit.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import { getBundledAgent } from "../task/agents";
import { discoverAgents, getAgent } from "../task/discovery";
import { type ExecutorOptions, runSubprocess } from "../task/executor";
import type { AgentDefinition, ModelSubstitutionWarning, SingleResult } from "../task/types";
import {
	collectEvidenceBundle,
	FRESH_AUDIT_ENTRY_TYPE,
	type FreshAuditEntryData,
	type FreshAuditEvidenceBundle,
	hashEvidenceBundle,
} from "./evidence";

export const FRESH_AUDIT_RECORD_SCHEMA = "gjc.fresh_audit.v1";
export const FRESH_AUDIT_ARTIFACT_TYPE = "fresh-audit";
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

/** Bash prefixes the premise audit may run; a strict subset of critic's read-only allowlist. */
const READ_ONLY_GIT_PREFIXES = new Set([
	"git status",
	"git log",
	"git show",
	"git diff",
	"git blame",
	"git rev-parse",
	"git ls-files",
]);
/** Tools that would reach back into the parent session or spawn further agents. */
const ISOLATION_BLOCKED_TOOLS = new Set(["irc", "task", "job"]);

export interface FreshAuditRecord {
	schema: typeof FRESH_AUDIT_RECORD_SCHEMA;
	createdAt: string;
	sourceSessionId: string;
	role: typeof FRESH_AUDIT_ROLE;
	mode: typeof FRESH_AUDIT_MODE;
	model: { requested: string[]; substitution?: ModelSubstitutionWarning };
	bundleHash: string;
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
	const restartMatch = /^restart(?:\s+(\S+))?\s*$/.exec(rest);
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
		if (!value) return { kind: "error", message: `--model requires a model pattern. ${FRESH_AUDIT_USAGE}` };
		model = value;
		rest = rest.slice(match[0].length).trimStart();
	}
	const focus = rest.trim();
	return { kind: "audit", ...(model ? { model } : {}), ...(focus ? { focus } : {}) };
}

/**
 * Clone the critic definition with runtime-enforced isolation: no fork
 * context, no parent-reaching tools, no spawning, and read-only git bash only.
 */
export function isolateCriticForPremiseAudit(critic: AgentDefinition): AgentDefinition {
	return {
		...critic,
		tools: critic.tools?.filter(tool => !ISOLATION_BLOCKED_TOOLS.has(tool)),
		spawns: undefined,
		forkContext: "forbidden",
		bashAllowedPrefixes: (critic.bashAllowedPrefixes ?? []).filter(prefix => READ_ONLY_GIT_PREFIXES.has(prefix)),
	};
}

export function renderPremiseAuditAssignment(
	bundle: FreshAuditEvidenceBundle,
	bundleHash: string,
	userFocus?: string,
): string {
	return prompt.render(premiseAuditTemplate, {
		bundle: JSON.stringify(bundle, null, 2),
		bundleHash,
		userFocus: userFocus ?? "",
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
	/** Test seam; defaults to project/user/bundled agent discovery. */
	resolveCritic?: (cwd: string) => Promise<AgentDefinition>;
	now?: () => Date;
}

async function resolveCriticDefinition(session: AgentSession, cwd: string): Promise<AgentDefinition> {
	const { agents } = await discoverAgents(cwd, undefined, session.settings);
	const critic = getAgent(agents, FRESH_AUDIT_ROLE) ?? getBundledAgent(FRESH_AUDIT_ROLE);
	if (!critic) throw new Error("The critic agent is unavailable.");
	return critic;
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
	const sessionId = session.sessionId;
	const { bundle, bundleHash } = await collectEvidenceBundle({
		sessionId,
		cwd,
		entries: sessionManager.getBranch(),
		userFocus: options.focus,
		signal: options.signal,
	});
	if (bundle.userRequests.entries.length === 0) {
		throw new Error("Nothing to audit yet (no user request in this session).");
	}

	const critic = isolateCriticForPremiseAudit(
		await (options.resolveCritic ?? (dir => resolveCriticDefinition(session, dir)))(cwd),
	);
	const modelPatterns = criticModelPatterns(session, critic, options.model);
	const assignment = renderPremiseAuditAssignment(bundle, bundleHash, bundle.userFocus);
	const runCritic = options.runCritic ?? runSubprocess;
	const result = await runCritic({
		cwd,
		agent: critic,
		task: assignment,
		assignment,
		description: "Fresh audit (premise-audit)",
		index: 0,
		id: `FreshAudit-${bundleHash.slice(0, 12)}`,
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
	const verdict = parseFreshAuditVerdict(result.output);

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
		bundle,
		verdict,
		criticOutput: result.output,
		...(bundle.priorAudit
			? { priorAudit: { artifact: bundle.priorAudit.artifact, bundleHash: bundle.priorAudit.bundleHash } }
			: {}),
	};
	const artifact = await persistFreshAuditRecord(session, record);
	return { artifact, record };
}

export function serializeFreshAuditRecord(record: FreshAuditRecord): string {
	return `${JSON.stringify(record, null, 2)}\n`;
}

/**
 * Save the record in the current session's artifact store and append the
 * `fresh-audit` custom entry used for audit-on-audit detection.
 */
export async function persistFreshAuditRecord(
	session: AgentSession,
	record: FreshAuditRecord,
	copiedFrom?: FreshAuditEntryData["copiedFrom"],
): Promise<string> {
	const id = await session.sessionManager.saveArtifact(serializeFreshAuditRecord(record), FRESH_AUDIT_ARTIFACT_TYPE);
	if (id === undefined) throw new Error("Session artifacts are unavailable; the fresh audit was not persisted.");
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
	if (hashEvidenceBundle(record.bundle) !== record.bundleHash) {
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
		`Artifact: \`${artifact}\` (evidence sha256 \`${record.bundleHash.slice(0, 16)}\`)`,
		`Model: ${record.model.substitution ? `${record.model.substitution.effective} (substituted for ${record.model.substitution.requested})` : record.model.requested.join(", ")}`,
	];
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
