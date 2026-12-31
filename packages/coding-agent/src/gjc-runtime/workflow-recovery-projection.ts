/**
 * Structured workflow recovery projection for compaction (#4560).
 *
 * Compaction previously preserved only a thin best-effort state projection
 * (active goal objective/status, workflow phase, open todos) plus a generic
 * continuation prompt. Long Ralplan/Ultragoal runs could therefore lose the
 * precise accepted scope/progress/evidence contract, then drift or spin in
 * zero-progress continuation loops after compaction.
 *
 * This module derives a bounded structured projection from the canonical
 * durable state — Ralplan `final`/`index.jsonl` run artifacts and Ultragoal
 * `goals.json` + `ledger.jsonl` — through read-only filesystem access. It
 * never mutates workflow state and degrades safely (undefined) on malformed,
 * stale, or tampered durable state so compaction falls back to the previous
 * thin projection rather than failing.
 */
import * as crypto from "node:crypto";
import { type BigIntStats, constants as nodeFsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { prompt } from "@gajae-code/utils";
import indexedReviewRecoveryPrompt from "../prompts/system/ralplan-indexed-review-recovery.md" with { type: "text" };
import legacyReviewRebindingPrompt from "../prompts/system/ralplan-legacy-review-rebinding.md" with { type: "text" };
import orphanArchitectReviewRecoveryPrompt from "../prompts/system/ralplan-orphan-architect-recovery.md" with {
	type: "text",
};
import orphanReviewRecoveryPrompt from "../prompts/system/ralplan-orphan-review-recovery.md" with { type: "text" };
import reviewJoinBlockerPrompt from "../prompts/system/ralplan-review-join-blocker.md" with { type: "text" };
import reviewRecoveryBlockerPrompt from "../prompts/system/ralplan-review-recovery-blocker.md" with { type: "text" };
import { modeStatePath, sessionPlansDir } from "./session-layout";
import { getUltragoalPaths, readProjectedUltragoalPlan, readUltragoalLedger } from "./ultragoal-runtime";

/** Skills whose durable state can produce a structured recovery projection. */
export type WorkflowRecoverySkill = "ralplan" | "ultragoal";

export interface WorkflowRecoveryScopeItem {
	kind: "accepted" | "non_goal";
	text: string;
}

export interface WorkflowRecoveryProjection {
	skill: WorkflowRecoverySkill;
	/** Canonical durable state that produced this projection. */
	source: "ralplan-final" | "ralplan-run" | "ultragoal-plan";
	/** Bounded accepted objective for the current work contract. */
	objective: string;
	/** Bounded accepted scope + explicit non-goals (scope reload, not expansion). */
	scope: WorkflowRecoveryScopeItem[];
	/** Bounded acceptance criteria / verification obligations. */
	acceptanceCriteria: string[];
	/** Unresolved decisions carried from the durable contract, bounded. */
	unresolved: string[];
	/** Durable identity + integrity digest of the source state. */
	provenance: {
		planPath?: string;
		runId?: string;
		stage?: string;
		sha256?: string;
	};
	/** Current goal + measurable progress counters from canonical state. */
	currentGoal?: {
		goalId: string;
		status: string;
		objective: string;
	};
	progress: {
		totalGoals?: number;
		completedGoals?: number;
		outstandingGoals?: number;
		/** Latest boundary review generation recorded in the ledger. */
		latestReviewGeneration?: number;
		/** Frozen source hash of the latest joined review cohort, if any. */
		latestCohortSourceHash?: string;
		/** Ledger event id of the newest event backing this projection. */
		latestLedgerEventId?: string;
	};
	/** Exact next bounded action class for resumption. */
	nextAction: {
		actionClass:
			| "continue-current-goal"
			| "start-next-goal"
			| "resolve-review-blockers"
			| "run-boundary-cohort"
			| "run-plan-review"
			| "revise-plan"
			| "reconcile-intent"
			| "final-aggregate-checkpoint"
			| "awaiting-approval"
			| "unknown";
		goalId?: string;
		detail?: string;
	};
	/** #4560: measurable-progress basis for bounding zero-progress cycles. */
	zeroProgress: {
		fingerprint: string;
		unchangedObservations: number;
		stalled: boolean;
	};
}
/** #4560: compaction-observation memory for zero-progress bounding. */
export interface WorkflowRecoveryZeroProgressMemory {
	/** Last observed progress fingerprint per skill. */
	lastFingerprint?: string;
	/** Consecutive compaction observations with an unchanged fingerprint. */
	unchangedObservations: number;
}

/** #4560: bound repeated zero-progress continuation cycles (#4560). */
export const ZERO_PROGRESS_STALL_THRESHOLD = 2;

export function trackWorkflowRecoveryZeroProgress(
	memory: WorkflowRecoveryZeroProgressMemory | undefined,
	projection: WorkflowRecoveryProjection,
): WorkflowRecoveryZeroProgressMemory {
	const fingerprint = hashWorkflowRecoveryProjection(projection);
	if (!memory) return { lastFingerprint: fingerprint, unchangedObservations: 0 };
	const unchanged = memory.lastFingerprint === fingerprint ? memory.unchangedObservations + 1 : 0;
	return { lastFingerprint: fingerprint, unchangedObservations: unchanged };
}

export function isWorkflowRecoveryStalled(memory: WorkflowRecoveryZeroProgressMemory | undefined): boolean {
	return (memory?.unchangedObservations ?? 0) >= ZERO_PROGRESS_STALL_THRESHOLD;
}

const MAX_OBJECTIVE_CHARS = 600;
const MAX_ITEM_CHARS = 240;
const MAX_SCOPE_ITEMS = 12;
const MAX_CRITERIA_ITEMS = 12;
const MAX_UNRESOLVED_ITEMS = 8;

function boundText(value: unknown, maxChars: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1)}…` : trimmed;
}

/** Whether two stats name the same regular file object. */
function sameFileObject(left: BigIntStats, right: BigIntStats): boolean {
	return left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino;
}

/** Whether two stats bracket one unmodified regular-file incarnation. */
function sameFileIncarnation(left: BigIntStats, right: BigIntStats): boolean {
	return (
		sameFileObject(left, right) &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs
	);
}

function artifactDigest(buffer: Buffer): { text: string; sha256: string } {
	return {
		text: buffer.toString("utf8"),
		sha256: `sha256:${crypto.createHash("sha256").update(buffer).digest("hex")}`,
	};
}

/**
 * Windows has no `O_NOFOLLOW`, so prove the opened regular file's identity
 * around the read instead: the pre-open `lstat`, opened descriptor stat, and
 * post-open `lstat` must name the same file object, and the settled descriptor
 * must still be that unmodified incarnation before any bytes are trusted.
 */
async function readArtifactWithDigestWindows(filePath: string): Promise<{ text: string; sha256: string } | undefined> {
	let before: BigIntStats;
	try {
		before = await fs.lstat(filePath, { bigint: true });
	} catch {
		return undefined;
	}
	if (before.isSymbolicLink() || !before.isFile()) return undefined;
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(filePath, nodeFsConstants.O_RDONLY);
		const opened = await handle.stat({ bigint: true });
		if (!sameFileObject(before, opened)) return undefined;
		const afterOpen = await fs.lstat(filePath, { bigint: true }).catch(() => undefined);
		if (!afterOpen || afterOpen.isSymbolicLink() || !sameFileObject(before, afterOpen)) return undefined;
		const buffer = await handle.readFile();
		const settled = await handle.stat({ bigint: true });
		if (!sameFileIncarnation(opened, settled) || settled.size !== BigInt(buffer.byteLength)) return undefined;
		const afterRead = await fs.lstat(filePath, { bigint: true }).catch(() => undefined);
		if (!afterRead || afterRead.isSymbolicLink() || !sameFileObject(opened, afterRead)) return undefined;
		return artifactDigest(buffer);
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => {});
	}
}

/**
 * Read an artifact exactly once and derive both its text and its digest from
 * the same bytes. Reading for projection and reopening for hashing lets a
 * concurrent replacement produce a digest over benign bytes while different
 * bytes reach the continuation prompt, so the two must never be split.
 * The handle is opened with `O_NOFOLLOW` on POSIX and identity-checked around
 * the open on Windows; its identity is verified to be a regular file before
 * any bytes are trusted.
 */
async function readArtifactWithDigest(filePath: string): Promise<{ text: string; sha256: string } | undefined> {
	if (process.platform === "win32") return await readArtifactWithDigestWindows(filePath);
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(filePath, nodeFsConstants.O_RDONLY | nodeFsConstants.O_NOFOLLOW);
		const stat = await handle.stat();
		if (!stat.isFile()) return undefined;
		const buffer = await handle.readFile();
		return artifactDigest(buffer);
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => {});
	}
}

interface ParsedHeadingSection {
	title: string;
	lines: string[];
}

/** Split a markdown artifact into bounded `## `-level sections. */
function parseMarkdownSections(markdown: string): ParsedHeadingSection[] {
	const sections: ParsedHeadingSection[] = [];
	let current: ParsedHeadingSection | undefined;
	for (const rawLine of markdown.split(/\r?\n/)) {
		const heading = /^##\s+(.*)$/.exec(rawLine);
		if (heading) {
			current = { title: heading[1].trim(), lines: [] };
			sections.push(current);
		} else if (current) {
			current.lines.push(rawLine);
		}
	}
	return sections.slice(0, 24);
}

/** Extract bounded list items from a section body (normalizes nested bullets). */
function sectionListItems(section: ParsedHeadingSection | undefined, maxItems: number): string[] {
	if (!section) return [];
	const items: string[] = [];
	for (const line of section.lines) {
		const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
		const text = boundText(bullet ? bullet[1] : line.trim().length > 0 ? line : undefined, MAX_ITEM_CHARS);
		if (text) items.push(text);
		if (items.length >= maxItems) break;
	}
	return items;
}

function findSection(sections: ParsedHeadingSection[], needles: readonly string[]): ParsedHeadingSection | undefined {
	const normalized = needles.map(needle => needle.toLowerCase());
	return sections.find(section => normalized.some(needle => section.title.toLowerCase().includes(needle)));
}

function findSectionExact(
	sections: ParsedHeadingSection[],
	titles: readonly string[],
): ParsedHeadingSection | undefined {
	const normalized = new Set(titles.map(title => title.toLowerCase()));
	return sections.find(section => normalized.has(section.title.toLowerCase()));
}

/**
 * Verify that every component of `child` below `root` is a real directory and
 * not a symlink. Checking only the leaf is insufficient: a symlinked ancestor
 * can relocate the effective root outside the expected tree while the leaf's
 * relative-realpath check still succeeds.
 */
async function isSymlinkFreeDescent(root: string, child: string): Promise<boolean> {
	const relative = path.relative(root, child);
	if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
	let current = root;
	for (const segment of relative.split(path.sep).filter(Boolean)) {
		current = path.join(current, segment);
		const stat = await fs.lstat(current);
		if (stat.isSymbolicLink()) return false;
	}
	return true;
}

/** Verify an identifiable base-era indexed review row whose Planner binding predates `planner_receipt`. */
async function legacyReviewRebindForRow(
	input: RalplanProjectionInput,
	runDir: string,
	plansRoot: string,
	row: RalplanProjectionRow,
	lane: ReviewLane,
	planner: ReviewPlannerContext | undefined,
): Promise<LegacyReviewRebind | undefined> {
	if (row.planner_receipt !== undefined) return undefined;
	if (row.stage !== lane || !validReviewStageN(row.stage_n) || !planner) return undefined;
	if (typeof row.path !== "string" || row.path.trim().length === 0) return undefined;
	if (typeof row.sha256 !== "string" || row.sha256.trim().length === 0) return undefined;
	const stageN = row.stage_n;
	const artifactPath = await resolveRalplanArtifactPath(runDir, row.path, plansRoot);
	if (!artifactPath) return undefined;
	const canonicalPath = await resolveRalplanArtifactPath(
		runDir,
		`stage-${String(stageN).padStart(2, "0")}-${lane}.md`,
		plansRoot,
	);
	if (!canonicalPath || canonicalPath !== artifactPath) return undefined;
	const artifact = await readArtifactWithDigest(artifactPath);
	if (!artifact) return undefined;
	const recorded = row.sha256.startsWith("sha256:") ? row.sha256 : `sha256:${row.sha256}`;
	if (!/^sha256:[0-9a-f]{64}$/.test(recorded) || recorded !== artifact.sha256) return undefined;
	const verdict = extractReviewLaneVerdict(artifact.text, lane);
	if (!verdict) return undefined;
	if (lane === "architect" && !extractArchitectRecommendation(artifact.text)) return undefined;
	if (stateVerdictDisagrees(input, lane, stageN, verdict)) return undefined;
	return {
		lane,
		stageN,
		artifactPath,
		sha256: artifact.sha256,
		verdict,
		heading: REVIEW_LANE_VERDICT_HEADING[lane],
	};
}

async function resolveReviewReceipt(
	input: RalplanProjectionInput,
	runDir: string,
	plansRoot: string,
	row: RalplanProjectionRow,
	lane: ReviewLane,
	planner: ReviewPlannerContext | undefined,
): Promise<ReviewReceiptCheck> {
	const verified = await verifiedReviewReceipt(runDir, plansRoot, row, lane, planner);
	if (verified) return { status: "verified", receipt: verified };
	const legacy = await legacyReviewRebindForRow(input, runDir, plansRoot, row, lane, planner);
	if (legacy) return { status: "legacy", rebind: legacy };
	return { status: "invalid" };
}

function legacyReviewRebindingAction(
	input: RalplanProjectionInput,
	rows: readonly RalplanProjectionRow[],
	checks: readonly ReviewReceiptCheck[],
): WorkflowRecoveryProjection["nextAction"] | undefined {
	if (checks.some(check => check.status === "invalid")) return undefined;
	const receipts = checks.flatMap(check => (check.status === "legacy" ? [check.rebind] : []));
	if (receipts.length === 0) return undefined;
	const hasReviewState =
		input.lastReviewVerdict !== undefined ||
		input.lastReviewVerdictLane !== undefined ||
		input.lastReviewVerdictStageN !== undefined;
	const latestReview = [...rows].reverse().find(row => row.stage === "architect" || row.stage === "critic");
	if (
		hasReviewState &&
		latestReview &&
		(input.lastReviewVerdictLane !== latestReview.stage || input.lastReviewVerdictStageN !== latestReview.stage_n)
	) {
		return undefined;
	}
	return {
		actionClass: "run-plan-review",
		detail: prompt
			.render(legacyReviewRebindingPrompt, {
				sessionId: input.sessionId,
				runId: input.runId,
				receipts,
			})
			.trim(),
	};
}

function stateVerdictDisagreementBlocker(
	input: RalplanProjectionInput,
	receipts: readonly { row: RalplanProjectionRow; lane: ReviewLane; receipt: VerifiedReviewReceipt }[],
): WorkflowRecoveryProjection["nextAction"] | undefined {
	for (const { row, lane, receipt } of receipts) {
		if (!validReviewStageN(row.stage_n)) continue;
		if (stateVerdictDisagrees(input, lane, row.stage_n, receipt.verdict)) {
			return {
				actionClass: "awaiting-approval",
				detail: prompt.render(reviewRecoveryBlockerPrompt).trim(),
			};
		}
	}
	return undefined;
}

async function resolveRalplanArtifactPath(
	runDir: string,
	recordedPath: string,
	plansRoot: string,
): Promise<string | undefined> {
	const candidate = path.isAbsolute(recordedPath) ? recordedPath : path.resolve(runDir, recordedPath);
	try {
		// Anchor beneath a canonical, symlink-free session plans root so that no
		// ancestor of the run directory can redirect recovery out of the tree.
		const plansReal = await fs.realpath(plansRoot);
		if (!(await isSymlinkFreeDescent(plansReal, path.resolve(runDir)))) return undefined;
		const runStat = await fs.lstat(runDir);
		if (!runStat.isDirectory() || runStat.isSymbolicLink()) return undefined;
		if (!(await isSymlinkFreeDescent(path.resolve(runDir), candidate))) return undefined;
		const [runReal, artifactReal] = await Promise.all([fs.realpath(runDir), fs.realpath(candidate)]);
		const relative = path.relative(runReal, artifactReal);
		if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
		const stat = await fs.lstat(artifactReal);
		return stat.isFile() ? artifactReal : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Extract the bounded objective from a Ralplan final plan artifact. The
 * objective is the first non-empty prose line of the document (before the
 * first `##` heading), which is the durable plan statement of intent.
 */
function objectiveFromMarkdown(markdown: string): string | undefined {
	for (const rawLine of markdown.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line.startsWith("#")) continue;
		if (line.length === 0) continue;
		return boundText(line, MAX_OBJECTIVE_CHARS);
	}
	return undefined;
}

export interface RalplanFinalProjectionInput {
	cwd: string;
	sessionId: string;
	runId: string;
}

interface RalplanProjectionInput extends RalplanFinalProjectionInput {
	lastReviewVerdict?: string;
	lastReviewVerdictLane?: string;
	lastReviewVerdictStageN?: number;
}

interface RalplanProjectionRow {
	stage?: unknown;
	stage_n?: unknown;
	path?: unknown;
	sha256?: unknown;
	event?: unknown;
	planning_stuck?: unknown;
	planner_receipt?: unknown;
}

interface ReviewPlannerContext {
	stage: "planner" | "revision";
	stageN: number;
	resolvedPath: string;
	sha256: string;
}

const REVIEW_LANE_VERDICT_HEADING = {
	critic: "Verdict",
	architect: "Architectural Status",
} as const;

const REVIEW_LANE_VERDICTS = {
	critic: ["OKAY", "ITERATE", "REJECT"],
	architect: ["CLEAR", "WATCH", "BLOCK"],
} as const;

const ARCHITECT_RECOMMENDATIONS = ["APPROVE", "COMMENT", "REQUEST CHANGES"] as const;

type ReviewLane = keyof typeof REVIEW_LANE_VERDICT_HEADING;

function extractBoundedSectionToken(markdown: string, heading: string, allowed: readonly string[]): string | undefined {
	const sections = [...markdown.matchAll(/^## ([^\r\n]+)\r?\n\s*([^\r\n]+)/gm)].filter(
		match => match[1].trim() === heading,
	);
	const token = sections[0]?.[2].trim().match(/^(?:\*\*([A-Z][A-Z ]*?)\*\*|`([A-Z][A-Z ]*?)`|([A-Z][A-Z ]*?))\.?$/);
	const value = (token?.[1] ?? token?.[2] ?? token?.[3])?.trim();
	if (sections.length !== 1 || !value || !allowed.includes(value)) return undefined;
	return value;
}

function extractReviewLaneVerdict(markdown: string, lane: ReviewLane): string | undefined {
	return extractBoundedSectionToken(markdown, REVIEW_LANE_VERDICT_HEADING[lane], REVIEW_LANE_VERDICTS[lane]);
}

function extractArchitectRecommendation(markdown: string): string | undefined {
	return extractBoundedSectionToken(markdown, "Code Review Recommendation", ARCHITECT_RECOMMENDATIONS);
}

function validReviewStageN(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 999;
}

function latestPassOpenerIndex(rows: readonly RalplanProjectionRow[]): number {
	for (let index = rows.length - 1; index >= 0; index--) {
		if (rows[index]?.stage === "planner" || rows[index]?.stage === "revision") return index;
	}
	return -1;
}

/**
 * Find the latest review receipt appended in the current planner/revision pass.
 * Index append order opens a pass; review stage_n may equal the Planner pass
 * (supported same-pass convention) or be greater in older ledgers, but never
 * an earlier pass.
 */
function findSamePassReviewRow(
	rows: readonly RalplanProjectionRow[],
	openerIndex: number,
	plannerStageN: unknown,
	lane: ReviewLane,
): RalplanProjectionRow | undefined {
	if (openerIndex < 0 || !validReviewStageN(plannerStageN)) return undefined;
	for (let index = rows.length - 1; index > openerIndex; index--) {
		const row = rows[index];
		if (row?.stage !== lane) continue;
		if (!validReviewStageN(row.stage_n) || row.stage_n < plannerStageN) continue;
		return row;
	}
	return undefined;
}

interface VerifiedReviewReceipt {
	verdict: string;
	recommendation?: string;
}

interface LegacyReviewRebind {
	lane: ReviewLane;
	stageN: number;
	artifactPath: string;
	sha256: string;
	verdict: string;
	heading: string;
}

type ReviewReceiptCheck =
	| { status: "verified"; receipt: VerifiedReviewReceipt }
	| { status: "legacy"; rebind: LegacyReviewRebind }
	| { status: "invalid" };

function stateVerdictDisagrees(
	input: RalplanProjectionInput,
	lane: ReviewLane,
	stageN: number,
	verdict: string,
): boolean {
	if (input.lastReviewVerdictLane !== lane) return false;
	if (input.lastReviewVerdictStageN !== stageN) return false;
	return typeof input.lastReviewVerdict === "string" && input.lastReviewVerdict !== verdict;
}

/** Verify an indexed review receipt against its immutable artifact, verdict heading, and reviewed Planner pass. */
async function verifiedReviewReceipt(
	runDir: string,
	plansRoot: string,
	row: RalplanProjectionRow,
	lane: ReviewLane,
	planner: ReviewPlannerContext | undefined,
): Promise<VerifiedReviewReceipt | undefined> {
	if (typeof row.path !== "string" || row.path.trim().length === 0) return undefined;
	if (typeof row.sha256 !== "string" || row.sha256.trim().length === 0) return undefined;
	const binding = parseReviewPlannerReceipt(row.planner_receipt);
	if (!binding || !planner) return undefined;
	if (binding.stage !== planner.stage || binding.stageN !== planner.stageN || binding.sha256 !== planner.sha256) {
		return undefined;
	}
	const bindingPath = await resolveRalplanArtifactPath(runDir, binding.path, plansRoot);
	if (!bindingPath || bindingPath !== planner.resolvedPath) return undefined;
	const artifactPath = await resolveRalplanArtifactPath(runDir, row.path, plansRoot);
	if (!artifactPath) return undefined;
	const artifact = await readArtifactWithDigest(artifactPath);
	if (!artifact) return undefined;
	const recorded = row.sha256.startsWith("sha256:") ? row.sha256 : `sha256:${row.sha256}`;
	if (!/^sha256:[0-9a-f]{64}$/.test(recorded) || recorded !== artifact.sha256) return undefined;
	const verdict = extractReviewLaneVerdict(artifact.text, lane);
	if (!verdict) return undefined;
	if (lane === "architect") {
		const recommendation = extractArchitectRecommendation(artifact.text);
		if (!recommendation) return undefined;
		return { verdict, recommendation };
	}
	return { verdict };
}

function parseReviewPlannerReceipt(
	value: unknown,
): { stage: "planner" | "revision"; stageN: number; path: string; sha256: string } | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (record.stage !== "planner" && record.stage !== "revision") return undefined;
	if (!validReviewStageN(record.stage_n)) return undefined;
	if (typeof record.path !== "string" || record.path.trim().length === 0) return undefined;
	if (typeof record.sha256 !== "string" || record.sha256.trim().length === 0) return undefined;
	const rawSha = record.sha256.startsWith("sha256:") ? record.sha256.slice(7) : record.sha256;
	if (!/^[0-9a-f]{64}$/i.test(rawSha)) return undefined;
	return {
		stage: record.stage,
		stageN: record.stage_n,
		path: record.path,
		sha256: `sha256:${rawSha.toLowerCase()}`,
	};
}

/** Discover the artifact-before-index crash gap before spending another lane pass. */
async function orphanCriticRecovery(
	input: RalplanProjectionInput,
	runDir: string,
	plansRoot: string,
	rows: RalplanProjectionRow[],
	plannerReceipt: { stage: "planner" | "revision"; path: string; sha256: string; stageN: unknown },
): Promise<WorkflowRecoveryProjection["nextAction"] | undefined> {
	const blocker: WorkflowRecoveryProjection["nextAction"] = {
		actionClass: "awaiting-approval",
		detail: prompt.render(reviewRecoveryBlockerPrompt).trim(),
	};
	let names: string[];
	try {
		names = await fs.readdir(runDir);
	} catch {
		return blocker;
	}
	// An invalid Planner pass must not hide the orphan from the blocker below.
	const validPlannerPass =
		typeof plannerReceipt.stageN === "number" &&
		Number.isInteger(plannerReceipt.stageN) &&
		plannerReceipt.stageN >= 1 &&
		plannerReceipt.stageN <= 999;
	const plannerStages = rows
		.filter(row => row.stage === "planner" || row.stage === "revision")
		.map(row => row.stage_n)
		.filter((stageN): stageN is number => typeof stageN === "number" && Number.isInteger(stageN));
	const plannerPassStageN = validPlannerPass ? Math.max(plannerReceipt.stageN as number, ...plannerStages) : 0;
	const candidates = names.filter(name => {
		const match = /^stage-(\d{2,3})-critic\.md$/.exec(name);
		if (!match) return false;
		const stageN = Number(match[1]);
		return (
			stageN >= 1 &&
			stageN <= 999 &&
			name === `stage-${String(stageN).padStart(2, "0")}-critic.md` &&
			!rows.some(row => row.stage === "critic" && row.stage_n === stageN) &&
			(!validPlannerPass || stageN >= plannerPassStageN)
		);
	});
	if (candidates.length === 0) return undefined;
	if (candidates.length !== 1 || !validPlannerPass) return blocker;
	const artifactPath = await resolveRalplanArtifactPath(runDir, candidates[0], plansRoot);
	const artifact = artifactPath ? await readArtifactWithDigest(artifactPath) : undefined;
	if (!artifact || !artifactPath) return blocker;
	const verdict = extractReviewLaneVerdict(artifact.text, "critic");
	if (!verdict) return blocker;
	const stageN = Number(candidates[0].split("-")[1]);
	const openerIndex = latestPassOpenerIndex(rows);
	const plannerContext: ReviewPlannerContext | undefined = validPlannerPass
		? {
				stage: plannerReceipt.stage,
				stageN: plannerReceipt.stageN as number,
				resolvedPath: plannerReceipt.path,
				sha256: plannerReceipt.sha256,
			}
		: undefined;
	const verifiedSiblingReceipts = new Map<number, { verdict: string; recommendation?: string } | undefined>();
	const verifiedSamePassArchitectSibling = async (rowIndex: number) => {
		if (rowIndex <= openerIndex) return undefined;
		const row = rows[rowIndex];
		if (row?.stage !== "architect" || !validReviewStageN(row.stage_n)) return undefined;
		if (verifiedSiblingReceipts.has(rowIndex)) return verifiedSiblingReceipts.get(rowIndex);
		const receipt = await verifiedReviewReceipt(runDir, plansRoot, row, "architect", plannerContext);
		verifiedSiblingReceipts.set(rowIndex, receipt);
		return receipt;
	};
	// A lower-stage same-pass receipt is safe to replay only while every newer
	// indexed stage is a verified Architect sibling from the same Planner pass.
	// A newer same-lane row, newer pass, or unverifiable sibling must fail closed.
	for (const [rowIndex, row] of rows.entries()) {
		if (typeof row.stage_n !== "number" || row.stage_n <= stageN) continue;
		if (!(await verifiedSamePassArchitectSibling(rowIndex))) return blocker;
	}
	// A newer persisted verdict may only come from that verified same-pass sibling;
	// replay must not rewind a newer same-lane or newer-pass routing projection.
	if (typeof input.lastReviewVerdictStageN === "number" && input.lastReviewVerdictStageN > stageN) {
		if (input.lastReviewVerdictLane !== "architect") return blocker;
		const persistedRowIndex = rows.findLastIndex(
			row => row.stage === "architect" && row.stage_n === input.lastReviewVerdictStageN,
		);
		const receipt = persistedRowIndex < 0 ? undefined : await verifiedSamePassArchitectSibling(persistedRowIndex);
		if (!receipt) return blocker;
		if (typeof input.lastReviewVerdict === "string" && input.lastReviewVerdict !== receipt.verdict) return blocker;
	}
	return {
		actionClass: "run-plan-review",
		detail: prompt
			.render(orphanReviewRecoveryPrompt, {
				plannerPath: plannerReceipt.path,
				plannerSha256: plannerReceipt.sha256,
				plannerStageN: plannerReceipt.stageN,
				distinctPlannerStageN: plannerReceipt.stageN !== stageN,
				artifactPath,
				sha256: artifact.sha256,
				runId: input.runId,
				sessionId: input.sessionId,
				stageN,
				verdict,
			})
			.trim(),
	};
}

/**
 * Discover a durable same-pass Architect artifact whose index append was
 * interrupted before a Critic OKAY receipt was indexed. Valid artifacts project
 * exact replay; absent or unverifiable ones stay with the join blocker.
 */
async function orphanArchitectRecovery(
	input: RalplanProjectionInput,
	runDir: string,
	plansRoot: string,
	rows: RalplanProjectionRow[],
	plannerReceipt: { path: string; sha256: string; stageN: unknown },
	criticStageN: unknown,
): Promise<WorkflowRecoveryProjection["nextAction"] | undefined> {
	const validStageN = (value: unknown): value is number =>
		typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 999;
	const plannerStageN = plannerReceipt.stageN;
	const criticPassStageN = criticStageN;
	if (!validStageN(plannerStageN) || !validStageN(criticPassStageN) || criticPassStageN < plannerStageN) {
		return undefined;
	}
	let names: string[];
	try {
		names = await fs.readdir(runDir);
	} catch {
		return undefined;
	}
	const candidates = names.filter(name => {
		const match = /^stage-(\d{2,3})-architect\.md$/.exec(name);
		if (!match) return false;
		const stageN = Number(match[1]);
		return (
			validStageN(stageN) &&
			name === `stage-${String(stageN).padStart(2, "0")}-architect.md` &&
			stageN >= plannerStageN &&
			stageN <= criticPassStageN &&
			!rows.some(row => row.stage === "architect" && row.stage_n === stageN)
		);
	});
	if (candidates.length !== 1) return undefined;
	const artifactName = candidates[0]!;
	const stageN = Number(artifactName.split("-")[1]);
	const artifactPath = await resolveRalplanArtifactPath(runDir, artifactName, plansRoot);
	const artifact = artifactPath ? await readArtifactWithDigest(artifactPath) : undefined;
	if (!artifact || !artifactPath) return undefined;
	const verdict = extractReviewLaneVerdict(artifact.text, "architect");
	const recommendation = extractArchitectRecommendation(artifact.text);
	if (!verdict || !recommendation) return undefined;
	return {
		actionClass: "run-plan-review",
		detail: prompt
			.render(orphanArchitectReviewRecoveryPrompt, {
				plannerPath: plannerReceipt.path,
				plannerSha256: plannerReceipt.sha256,
				plannerStageN,
				distinctPlannerStageN: plannerStageN !== stageN,
				artifactPath,
				sha256: artifact.sha256,
				runId: input.runId,
				sessionId: input.sessionId,
				stageN,
				verdict,
			})
			.trim(),
	};
}

/**
 * Build a recovery projection from the newest complete Ralplan `final` stage
 * row of a run. Returns undefined when no parseable final artifact exists —
 * compaction then degrades to the thin projection instead of guessing.
 */
async function projectRalplanRunInternal(
	input: RalplanProjectionInput,
	finalOnly: boolean,
): Promise<WorkflowRecoveryProjection | undefined> {
	const plansRoot = sessionPlansDir(input.cwd, input.sessionId);
	const runDir = path.join(plansRoot, "ralplan", input.runId);
	const rows: RalplanProjectionRow[] = [];
	try {
		const text = await fs.readFile(path.join(runDir, "index.jsonl"), "utf8");
		for (const line of text.split(/\r?\n/).map(value => value.trim())) {
			if (line.length === 0) continue;
			const parsed = JSON.parse(line) as unknown;
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
			rows.push(parsed as RalplanProjectionRow);
		}
	} catch {
		return undefined;
	}
	const finalRow = [...rows].reverse().find(row => row.stage === "final");
	const planRow = [...rows].reverse().find(row => row.stage === "revision" || row.stage === "planner");
	const artifactRow = finalOnly ? finalRow : (finalRow ?? planRow);
	if (
		typeof artifactRow?.path !== "string" ||
		artifactRow.path.trim().length === 0 ||
		typeof artifactRow.sha256 !== "string"
	)
		return undefined;
	const artifactPath = await resolveRalplanArtifactPath(runDir, artifactRow.path, plansRoot);
	if (!artifactPath) return undefined;
	const artifact = await readArtifactWithDigest(artifactPath);
	if (!artifact) return undefined;
	const markdown = artifact.text;
	const objective = objectiveFromMarkdown(markdown);
	if (!objective) return undefined;
	const sections = parseMarkdownSections(markdown);
	const primaryAcceptance = sectionListItems(
		findSection(sections, ["acceptance criteria", "verification", "test plan"]),
		MAX_CRITERIA_ITEMS,
	);
	const acceptance =
		primaryAcceptance.length > 0
			? primaryAcceptance
			: sectionListItems(findSectionExact(sections, ["acceptance"]), MAX_CRITERIA_ITEMS);
	const nonGoals = sectionListItems(
		findSectionExact(sections, ["non-goals", "non goals", "non-goal", "out of scope"]),
		MAX_SCOPE_ITEMS,
	);
	const unresolved = sectionListItems(
		findSection(sections, ["intent reconciliation", "open confirmation", "unresolved"]),
		MAX_UNRESOLVED_ITEMS,
	);
	const scope: WorkflowRecoveryScopeItem[] = sectionListItems(
		findSectionExact(sections, ["scope", "accepted scope"]),
		MAX_SCOPE_ITEMS,
	).map(text => ({ kind: "accepted" as const, text }));
	for (const text of nonGoals) scope.push({ kind: "non_goal" as const, text });
	const sha256 = artifact.sha256;
	const recorded = artifactRow.sha256.startsWith("sha256:") ? artifactRow.sha256 : `sha256:${artifactRow.sha256}`;
	if (!/^sha256:[0-9a-f]{64}$/.test(recorded) || recorded !== sha256) return undefined;
	const stage = typeof artifactRow.stage === "string" ? artifactRow.stage : "unknown";
	const latestStage = typeof rows.at(-1)?.stage === "string" ? rows.at(-1)?.stage : undefined;
	const plannerStage =
		artifactRow.stage === "planner" || artifactRow.stage === "revision" ? artifactRow.stage : undefined;
	const plannerStageN = plannerStage ? artifactRow.stage_n : undefined;
	const plannerContext: ReviewPlannerContext | undefined =
		plannerStage && validReviewStageN(plannerStageN)
			? { stage: plannerStage, stageN: plannerStageN, resolvedPath: artifactPath, sha256 }
			: undefined;
	const openerIndex = latestPassOpenerIndex(rows);
	const planningStuck = rows.some(row => row.event === "planning_stuck" && row.planning_stuck === true);
	const orphanRecovery =
		!planningStuck && stage !== "final"
			? await orphanCriticRecovery(input, runDir, plansRoot, rows, {
					stage: plannerStage ?? "planner",
					path: artifactPath,
					sha256,
					stageN: artifactRow.stage_n,
				})
			: undefined;
	let nextAction: WorkflowRecoveryProjection["nextAction"];
	if (planningStuck) {
		nextAction = { actionClass: "awaiting-approval", detail: "planning-stuck" };
	} else if (stage === "final") {
		nextAction = { actionClass: "awaiting-approval" };
	} else if (orphanRecovery) {
		nextAction = orphanRecovery;
	} else if (latestStage === "critic") {
		const latestRow = rows.at(-1);
		const criticStageN = latestRow?.stage_n;
		const currentVerdict =
			input.lastReviewVerdictLane === "critic" &&
			Number.isInteger(input.lastReviewVerdictStageN) &&
			input.lastReviewVerdictStageN === criticStageN;
		const criticRow = findSamePassReviewRow(rows, openerIndex, plannerStageN, "critic");
		const architectRow = findSamePassReviewRow(rows, openerIndex, plannerStageN, "architect");
		const persistedArchitectStageN =
			input.lastReviewVerdictLane === "architect" && validReviewStageN(input.lastReviewVerdictStageN)
				? input.lastReviewVerdictStageN
				: undefined;
		// A replayed lower/equal-stage Critic row is appended after a newer same-pass
		// Architect verdict, which the runtime intentionally preserves. Derive the
		// join from both verified receipts instead of requiring Critic to overwrite it.
		const replayedCriticUnderNewerSibling =
			!currentVerdict &&
			latestRow !== undefined &&
			criticRow === latestRow &&
			validReviewStageN(criticRow.stage_n) &&
			architectRow !== undefined &&
			validReviewStageN(architectRow.stage_n) &&
			architectRow.stage_n >= criticRow.stage_n &&
			persistedArchitectStageN === architectRow.stage_n;
		if (replayedCriticUnderNewerSibling) {
			const [criticCheck, architectCheck] = await Promise.all([
				resolveReviewReceipt(input, runDir, plansRoot, criticRow, "critic", plannerContext),
				resolveReviewReceipt(input, runDir, plansRoot, architectRow, "architect", plannerContext),
			]);
			if (criticCheck.status !== "verified" || architectCheck.status !== "verified") {
				nextAction = legacyReviewRebindingAction(input, rows, [criticCheck, architectCheck]) ?? {
					actionClass: "awaiting-approval",
					detail: prompt.render(reviewRecoveryBlockerPrompt).trim(),
				};
			} else if (criticCheck.receipt.verdict !== "OKAY") {
				nextAction = { actionClass: "revise-plan" };
			} else {
				const disagreement = stateVerdictDisagreementBlocker(input, [
					{ row: criticRow, lane: "critic", receipt: criticCheck.receipt },
					{ row: architectRow, lane: "architect", receipt: architectCheck.receipt },
				]);
				nextAction =
					disagreement ??
					(architectCheck.receipt.verdict === "CLEAR" && architectCheck.receipt.recommendation === "APPROVE"
						? { actionClass: "reconcile-intent" }
						: { actionClass: "revise-plan" });
			}
		} else if (!currentVerdict || !["OKAY", "ITERATE", "REJECT"].includes(input.lastReviewVerdict ?? "")) {
			nextAction = {
				actionClass: "run-plan-review",
				detail: prompt.render(indexedReviewRecoveryPrompt).trim(),
			};
		} else if (input.lastReviewVerdict === "OKAY") {
			if (architectRow) {
				const [criticCheck, architectCheck] = await Promise.all([
					criticRow
						? resolveReviewReceipt(input, runDir, plansRoot, criticRow, "critic", plannerContext)
						: Promise.resolve<ReviewReceiptCheck>({ status: "invalid" }),
					resolveReviewReceipt(input, runDir, plansRoot, architectRow, "architect", plannerContext),
				]);
				if (criticCheck.status !== "verified" || architectCheck.status !== "verified") {
					nextAction = legacyReviewRebindingAction(input, rows, [criticCheck, architectCheck]) ?? {
						actionClass: "awaiting-approval",
						detail: prompt.render(reviewJoinBlockerPrompt).trim(),
					};
				} else if (criticCheck.receipt.verdict !== "OKAY") {
					nextAction = { actionClass: "revise-plan" };
				} else {
					const disagreement = criticRow
						? stateVerdictDisagreementBlocker(input, [
								{ row: criticRow, lane: "critic", receipt: criticCheck.receipt },
								{ row: architectRow, lane: "architect", receipt: architectCheck.receipt },
							])
						: undefined;
					nextAction =
						disagreement ??
						(architectCheck.receipt.verdict === "CLEAR" && architectCheck.receipt.recommendation === "APPROVE"
							? { actionClass: "reconcile-intent" }
							: { actionClass: "revise-plan" });
				}
			} else {
				const architectRecovery = await orphanArchitectRecovery(
					input,
					runDir,
					plansRoot,
					rows,
					{
						path: artifactPath,
						sha256,
						stageN: plannerStageN,
					},
					criticStageN,
				);
				nextAction = architectRecovery ?? {
					actionClass: "awaiting-approval",
					detail: prompt.render(reviewJoinBlockerPrompt).trim(),
				};
			}
		} else {
			const criticCheck = criticRow
				? await resolveReviewReceipt(input, runDir, plansRoot, criticRow, "critic", plannerContext)
				: ({ status: "invalid" } as const);
			if (criticCheck.status === "verified") {
				const disagreement =
					criticRow && validReviewStageN(criticRow.stage_n)
						? stateVerdictDisagrees(input, "critic", criticRow.stage_n, criticCheck.receipt.verdict)
						: false;
				nextAction =
					criticCheck.receipt.verdict === "OKAY" || disagreement
						? {
								actionClass: "awaiting-approval",
								detail: prompt.render(reviewRecoveryBlockerPrompt).trim(),
							}
						: { actionClass: "revise-plan" };
			} else if (criticCheck.status === "legacy") {
				const architectCheck = architectRow
					? await resolveReviewReceipt(input, runDir, plansRoot, architectRow, "architect", plannerContext)
					: undefined;
				nextAction = legacyReviewRebindingAction(
					input,
					rows,
					architectCheck ? [criticCheck, architectCheck] : [criticCheck],
				) ?? {
					actionClass: "awaiting-approval",
					detail: prompt.render(reviewRecoveryBlockerPrompt).trim(),
				};
			} else {
				nextAction = criticRow
					? {
							actionClass: "awaiting-approval",
							detail: prompt.render(reviewRecoveryBlockerPrompt).trim(),
						}
					: { actionClass: "revise-plan" };
			}
		}
	} else if (latestStage === "architect") {
		const criticRow = findSamePassReviewRow(rows, openerIndex, plannerStageN, "critic");
		const architectRow = findSamePassReviewRow(rows, openerIndex, plannerStageN, "architect");
		if (criticRow && architectRow) {
			const [criticCheck, architectCheck] = await Promise.all([
				resolveReviewReceipt(input, runDir, plansRoot, criticRow, "critic", plannerContext),
				resolveReviewReceipt(input, runDir, plansRoot, architectRow, "architect", plannerContext),
			]);
			if (criticCheck.status !== "verified" || architectCheck.status !== "verified") {
				nextAction = legacyReviewRebindingAction(input, rows, [criticCheck, architectCheck]) ?? {
					actionClass: "awaiting-approval",
					detail: prompt.render(reviewRecoveryBlockerPrompt).trim(),
				};
			} else if (criticCheck.receipt.verdict !== "OKAY") {
				nextAction = { actionClass: "revise-plan" };
			} else {
				const disagreement = stateVerdictDisagreementBlocker(input, [
					{ row: criticRow, lane: "critic", receipt: criticCheck.receipt },
					{ row: architectRow, lane: "architect", receipt: architectCheck.receipt },
				]);
				nextAction =
					disagreement ??
					(architectCheck.receipt.verdict === "CLEAR" && architectCheck.receipt.recommendation === "APPROVE"
						? { actionClass: "reconcile-intent" }
						: { actionClass: "revise-plan" });
			}
		} else {
			nextAction = { actionClass: "run-plan-review" };
		}
	} else if (latestStage === "planner" || latestStage === "revision") {
		// The manifest requires planner -> intent before Architect/Critic consensus.
		// Resuming straight to review here would spend the expensive consensus lanes
		// on a draft whose material intent was never reconciled.
		nextAction = { actionClass: "reconcile-intent", detail: `${latestStage}-without-intent-receipt` };
	} else {
		nextAction = { actionClass: "run-plan-review" };
	}
	const projection: Omit<WorkflowRecoveryProjection, "zeroProgress"> = {
		skill: "ralplan",
		source: stage === "final" ? "ralplan-final" : "ralplan-run",
		objective,
		scope,
		acceptanceCriteria: acceptance,
		unresolved,
		provenance: { planPath: artifactPath, runId: input.runId, stage, sha256 },
		progress: {},
		nextAction,
	};
	return withZeroProgress(projection);
}

export async function projectRalplanFinalRun(
	input: RalplanFinalProjectionInput,
): Promise<WorkflowRecoveryProjection | undefined> {
	return await projectRalplanRunInternal(input, true);
}

export async function projectRalplanRun(
	input: RalplanProjectionInput,
): Promise<WorkflowRecoveryProjection | undefined> {
	return await projectRalplanRunInternal(input, false);
}

function isSafeRunId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.trim().length > 0 &&
		value === value.trim() &&
		path.basename(value) === value &&
		value !== "." &&
		value !== ".."
	);
}

/**
 * Project the active Ralplan run recorded in durable mode state. Only legacy
 * state without a run id may fall back to historical runs by index freshness.
 * A generation-bearing activation must never infer its contract from history.
 */
export async function projectLatestRalplanRun(input: {
	cwd: string;
	sessionId: string;
}): Promise<WorkflowRecoveryProjection | undefined> {
	const root = path.join(sessionPlansDir(input.cwd, input.sessionId), "ralplan");
	let stateText: string | undefined;
	try {
		stateText = await fs.readFile(modeStatePath(input.cwd, input.sessionId, "ralplan"), "utf8");
	} catch (error) {
		if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) {
			return undefined;
		}
	}
	if (stateText !== undefined) {
		let state: {
			active?: unknown;
			run_id?: unknown;
			ralplan_generation?: unknown;
			last_review_verdict?: unknown;
			last_review_verdict_lane?: unknown;
			last_review_verdict_stage_n?: unknown;
		};
		try {
			state = JSON.parse(stateText) as typeof state;
		} catch {
			return undefined;
		}
		if (state.active === false) return undefined;
		if (state.run_id !== undefined && !isSafeRunId(state.run_id)) return undefined;
		if (isSafeRunId(state.run_id)) {
			return await projectRalplanRun({
				...input,
				runId: state.run_id,
				lastReviewVerdict: typeof state.last_review_verdict === "string" ? state.last_review_verdict : undefined,
				lastReviewVerdictLane:
					typeof state.last_review_verdict_lane === "string" ? state.last_review_verdict_lane : undefined,
				lastReviewVerdictStageN:
					typeof state.last_review_verdict_stage_n === "number" ? state.last_review_verdict_stage_n : undefined,
			});
		}
		if (state.ralplan_generation !== undefined) return undefined;
	}
	try {
		const entries = await fs.readdir(root, { withFileTypes: true });
		const candidates = await Promise.all(
			entries
				.filter(entry => entry.isDirectory() && isSafeRunId(entry.name))
				.map(async entry => ({
					runId: entry.name,
					mtimeMs:
						(await fs.stat(path.join(root, entry.name, "index.jsonl")).catch(() => undefined))?.mtimeMs ?? -1,
				})),
		);
		candidates.sort((left, right) => right.mtimeMs - left.mtimeMs || left.runId.localeCompare(right.runId));
		for (const candidate of candidates) {
			const projection = await projectRalplanRun({ ...input, runId: candidate.runId });
			if (projection) return projection;
		}
	} catch {
		return undefined;
	}
	return undefined;
}
/**
 * Build a recovery projection from Ultragoal canonical durable state. The
 * accepted contract is the aggregate objective plus the goal list; progress
 * and next action are derived from `goals.json` status plus the newest ledger
 * receipts, never from conversation memory.
 */
export async function projectUltragoalRun(input: {
	cwd: string;
	sessionId: string;
}): Promise<WorkflowRecoveryProjection | undefined> {
	const plan = await readProjectedUltragoalPlan(input.cwd, input.sessionId).catch(() => null);
	if (!plan?.goals.length || plan.stopHeld || plan.supersededPlanSha256) return undefined;
	const ledger = await readUltragoalLedger(input.cwd, input.sessionId).catch(() => null);
	if (!ledger) return undefined;
	const paths = getUltragoalPaths(input.cwd, input.sessionId);
	const schedulable = plan.goals.filter(goal => goal.status !== "complete" && goal.status !== "superseded");
	const currentGoal = plan.goals.find(goal => goal.status === "active" || goal.status === "failed") ?? schedulable[0];
	const reviewBlocked = plan.goals.find(goal => goal.status === "review_blocked");
	const lastCheckpoint = [...ledger]
		.reverse()
		.find(event => event.event === "goal_checkpointed" && event.status === "complete");
	// Newest joined cohort generation/sourceHash across all complete checkpoints.
	let latestReviewGeneration: number | undefined;
	let latestCohortSourceHash: string | undefined;
	for (const event of ledger) {
		if (event.event !== "goal_checkpointed" || event.status !== "complete") continue;
		const cohort = readCohortFromLedgerEvent(event);
		if (!cohort) continue;
		if (latestReviewGeneration === undefined || cohort.reviewGeneration >= latestReviewGeneration) {
			latestReviewGeneration = cohort.reviewGeneration;
			latestCohortSourceHash = cohort.sourceHash;
		}
	}
	const outstanding = schedulable.length;
	const scope: WorkflowRecoveryScopeItem[] = [
		{
			kind: "accepted",
			text: boundText(plan.gjcObjective, MAX_OBJECTIVE_CHARS) ?? "Ultragoal aggregate run",
		},
	];
	for (const goal of plan.goals.slice(0, MAX_SCOPE_ITEMS - 1)) {
		const text = boundText(goal.title || goal.objective, MAX_ITEM_CHARS);
		if (text) scope.push({ kind: "accepted", text: `goal ${goal.id}: ${text}` });
	}
	const acceptance: string[] = [];
	for (const goal of plan.goals.slice(0, MAX_CRITERIA_ITEMS)) {
		// Acceptance = per-goal completion evidence currently recorded durably.
		const evidence = boundText(goal.evidence, MAX_ITEM_CHARS);
		if (goal.status === "complete" && evidence) acceptance.push(`${goal.id} complete: ${evidence}`);
	}
	let nextAction: WorkflowRecoveryProjection["nextAction"] = { actionClass: "unknown" };
	if (reviewBlocked) {
		nextAction = {
			actionClass: "resolve-review-blockers",
			goalId: reviewBlocked.id,
			detail: boundText(reviewBlocked.objective, MAX_ITEM_CHARS),
		};
	} else if (outstanding === 0) {
		nextAction = { actionClass: "final-aggregate-checkpoint" };
	} else if (currentGoal) {
		nextAction = {
			actionClass: currentGoal.status === "active" ? "continue-current-goal" : "start-next-goal",
			goalId: currentGoal.id,
			detail: boundText(currentGoal.objective, MAX_ITEM_CHARS),
		};
	}
	const projection: Omit<WorkflowRecoveryProjection, "zeroProgress"> = {
		skill: "ultragoal",
		source: "ultragoal-plan",
		objective: boundText(plan.gjcObjective, MAX_OBJECTIVE_CHARS) ?? "Ultragoal aggregate run",
		scope,
		acceptanceCriteria: acceptance,
		unresolved: reviewBlocked
			? [`review blockers open on ${reviewBlocked.id}`]
			: schedulable
					.filter(goal => goal.status === "blocked" || goal.status === "failed")
					.slice(0, MAX_UNRESOLVED_ITEMS)
					.map(goal =>
						`${goal.id} ${goal.status}: ${boundText(goal.evidence ?? "", MAX_ITEM_CHARS) ?? ""}`.trim(),
					),
		provenance: { planPath: paths.goalsPath },
		currentGoal: currentGoal
			? {
					goalId: currentGoal.id,
					status: currentGoal.status,
					objective: boundText(currentGoal.objective, MAX_OBJECTIVE_CHARS) ?? "",
				}
			: undefined,
		progress: {
			totalGoals: plan.goals.length,
			completedGoals: plan.goals.filter(goal => goal.status === "complete").length,
			outstandingGoals: outstanding,
			latestReviewGeneration,
			latestCohortSourceHash,
			latestLedgerEventId: lastCheckpoint?.eventId ?? [...ledger].at(-1)?.eventId,
		},
		nextAction,
	};
	return withZeroProgress(projection);
}

/** Attach a fresh zero-progress fingerprint to a built projection. */
function withZeroProgress(projection: Omit<WorkflowRecoveryProjection, "zeroProgress">): WorkflowRecoveryProjection {
	const fingerprint = hashWorkflowRecoveryProjection(projection as WorkflowRecoveryProjection);
	return {
		...projection,
		zeroProgress: { fingerprint, unchangedObservations: 0, stalled: false },
	};
}

function readCohortFromLedgerEvent(
	event: UltragoalLedgerLike,
): { reviewGeneration: number; sourceHash: string } | undefined {
	const gate = event.qualityGateJson;
	if (!gate || typeof gate !== "object" || Array.isArray(gate)) return undefined;
	const iteration = (gate as { iteration?: unknown }).iteration;
	if (!iteration || typeof iteration !== "object" || Array.isArray(iteration)) return undefined;
	const cohort = (iteration as { reviewCohort?: unknown }).reviewCohort;
	if (!cohort || typeof cohort !== "object" || Array.isArray(cohort)) return undefined;
	const reviewGeneration = (cohort as { reviewGeneration?: unknown }).reviewGeneration;
	const sourceHash = (cohort as { sourceHash?: unknown }).sourceHash;
	if (typeof reviewGeneration !== "number" || typeof sourceHash !== "string") return undefined;
	return { reviewGeneration, sourceHash };
}

interface UltragoalLedgerLike {
	event?: string;
	status?: string;
	eventId?: string;
	qualityGateJson?: unknown;
}

/** Stable digest over the projection's contract-relevant fields. */
export function hashWorkflowRecoveryProjection(projection: WorkflowRecoveryProjection): string {
	const basis = {
		skill: projection.skill,
		source: projection.source,
		objective: projection.objective,
		scope: projection.scope,
		acceptanceCriteria: projection.acceptanceCriteria,
		unresolved: projection.unresolved,
		provenance: projection.provenance,
		currentGoal: projection.currentGoal,
		progressBasis: {
			totalGoals: projection.progress.totalGoals,
			completedGoals: projection.progress.completedGoals,
			outstandingGoals: projection.progress.outstandingGoals,
			latestCohortSourceHash: projection.progress.latestCohortSourceHash,
		},
		nextAction: projection.nextAction,
	};
	return `sha256:${crypto.createHash("sha256").update(JSON.stringify(basis)).digest("hex")}`;
}
