import { scheduler } from "node:timers/promises";
import { getClaudeCodeVersion } from "../providers/claude-code-version";
import {
	type CredentialRankingStrategy,
	UsageAccessDeniedError,
	type UsageAmount,
	type UsageFetchContext,
	type UsageFetchParams,
	type UsageLimit,
	type UsageProvider,
	type UsageReport,
	type UsageStatus,
	type UsageWindow,
} from "../usage";
import { isRecord, toNumber } from "../utils";

const DEFAULT_ENDPOINT = "https://api.anthropic.com/api/oauth";
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const BASE_RETRY_DELAY_MS = 500;
/**
 * Ceiling for a server-supplied `Retry-After`. Matches `OPENAI_RETRY_DELAY_CAP_MS`
 * and `fetchWithRetry`'s `DEFAULT_MAX_DELAY_MS`. Without it a hostile or
 * misconfigured endpoint stalls the usage fetch for as long as it likes
 * (`Retry-After: 86400` previously produced a 24h sleep).
 */
const MAX_RETRY_DELAY_MS = 60_000;

const CLAUDE_HEADERS = {
	accept: "application/json, text/plain, */*",
	"accept-encoding": "gzip, compress, deflate, br",
	"anthropic-beta":
		"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05",
	"content-type": "application/json",
	connection: "keep-alive",
} as const;

function normalizeClaudeBaseUrl(baseUrl?: string): string {
	if (!baseUrl?.trim()) return DEFAULT_ENDPOINT;
	const trimmed = baseUrl.trim().replace(/\/+$/, "");
	const lower = trimmed.toLowerCase();
	if (lower.endsWith("/api/oauth")) return trimmed;
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return DEFAULT_ENDPOINT;
	}
	let path = url.pathname.replace(/\/+$/, "");
	if (path === "/") path = "";
	if (path.toLowerCase().endsWith("/v1")) {
		path = path.slice(0, -3);
	}
	if (!path) return `${url.origin}/api/oauth`;
	return `${url.origin}${path}/api/oauth`;
}

interface ClaudeUsageBucket {
	utilization?: number;
	resets_at?: string;
}

interface ParsedUsageBucket {
	utilization?: number;
	resetsAt?: number;
}

interface ClaudeUsageResponse {
	five_hour?: ClaudeUsageBucket | null;
	seven_day?: ClaudeUsageBucket | null;
	seven_day_opus?: ClaudeUsageBucket | null;
	seven_day_sonnet?: ClaudeUsageBucket | null;
}

type ClaudeUsagePayload = {
	payload: ClaudeUsageResponse;
	orgId?: string;
	/** When the provider answered `/usage`. */
	fetchedAt: number;
};

function parseIsoTime(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function parseBucket(bucket: unknown): ParsedUsageBucket | undefined {
	if (!isRecord(bucket)) return undefined;
	const utilization = toNumber(bucket.utilization);
	const resetsAt = parseIsoTime(typeof bucket.resets_at === "string" ? bucket.resets_at : undefined);
	if (utilization === undefined && resetsAt === undefined) {
		return undefined;
	}
	return { utilization, resetsAt };
}

function getPayloadString(payload: Record<string, unknown>, key: string): string | undefined {
	const value = payload[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function getNestedPayloadString(payload: Record<string, unknown>, key: string, nestedKey: string): string | undefined {
	const nested = payload[key];
	return isRecord(nested) ? getPayloadString(nested, nestedKey) : undefined;
}

function extractUsageIdentity(payload: ClaudeUsageResponse, orgId?: string): { accountId?: string; email?: string } {
	if (!isRecord(payload)) return { accountId: orgId };
	const accountId =
		getPayloadString(payload, "account_id") ??
		getPayloadString(payload, "accountId") ??
		getPayloadString(payload, "user_id") ??
		getPayloadString(payload, "userId") ??
		getPayloadString(payload, "org_id") ??
		getPayloadString(payload, "orgId") ??
		getNestedPayloadString(payload, "account", "uuid") ??
		getNestedPayloadString(payload, "account", "id") ??
		getNestedPayloadString(payload, "organization", "uuid") ??
		getNestedPayloadString(payload, "organization", "id") ??
		getNestedPayloadString(payload, "user", "uuid") ??
		getNestedPayloadString(payload, "user", "id") ??
		orgId;
	const email =
		getPayloadString(payload, "email") ??
		getPayloadString(payload, "user_email") ??
		getPayloadString(payload, "userEmail") ??
		getNestedPayloadString(payload, "account", "email") ??
		getNestedPayloadString(payload, "user", "email");
	return { accountId, email };
}

function hasUsageData(payload: ClaudeUsageResponse): boolean {
	return (
		parseBucket(payload.five_hour)?.utilization !== undefined ||
		parseBucket(payload.seven_day)?.utilization !== undefined ||
		parseBucket(payload.seven_day_opus)?.utilization !== undefined ||
		parseBucket(payload.seven_day_sonnet)?.utilization !== undefined
	);
}

function isRetryableStatus(status: number): boolean {
	return status === 429 || (status >= 500 && status < 600);
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	if (!isRecord(error)) return false;
	return error.name === "AbortError" || error.name === "TimeoutError";
}

/**
 * Honour the server hint but never exceed `MAX_RETRY_DELAY_MS`, and never
 * return a negative/non-finite delay. Keeps the sleep bounded so an abort has
 * an upper bound to fire within.
 */
function clampRetryDelay(baseline: number, hintMs: number): number {
	const hint = Number.isFinite(hintMs) ? Math.max(0, hintMs) : 0;
	return Math.min(Math.max(baseline, hint), MAX_RETRY_DELAY_MS);
}

function retryDelayMs(attempt: number, retryAfter: string | null): number {
	const baseline = BASE_RETRY_DELAY_MS * 2 ** attempt;
	if (!retryAfter?.trim()) return baseline;
	const seconds = Number.parseFloat(retryAfter);
	if (Number.isFinite(seconds)) return clampRetryDelay(baseline, seconds * 1000);
	const dateDelay = Date.parse(retryAfter) - Date.now();
	return Number.isFinite(dateDelay) ? clampRetryDelay(baseline, dateDelay) : baseline;
}

/**
 * Delay before the next attempt, or `undefined` when there is none: attempts are
 * used up, or the request times out before the retry could start. Credential
 * selection awaits this fetch, so sleeping toward a retry the timeout cancels
 * only stalls startup and turns for the rest of the budget.
 */
function nextRetryDelayMs(attempt: number, retryAfter: string | null, deadlineAt?: number): number | undefined {
	if (attempt >= MAX_ATTEMPTS - 1) return undefined;
	const delayMs = retryDelayMs(attempt, retryAfter);
	return deadlineAt !== undefined && Date.now() + delayMs >= deadlineAt ? undefined : delayMs;
}

async function waitBeforeRetry(
	delayMs: number | undefined,
	signal?: AbortSignal,
	retryWait?: UsageFetchContext["retryWait"],
): Promise<boolean> {
	if (delayMs === undefined || signal?.aborted) return false;
	try {
		if (retryWait) {
			await retryWait(delayMs, signal);
		} else {
			await scheduler.wait(delayMs, { signal });
		}
		return !signal?.aborted;
	} catch (error) {
		if (isAbortError(error, signal)) return false;
		throw error;
	}
}

async function fetchUsagePayload(
	url: string,
	headers: Record<string, string>,
	ctx: UsageFetchContext,
	{ signal, deadlineAt }: Pick<UsageFetchParams, "signal" | "deadlineAt">,
): Promise<ClaudeUsagePayload | null> {
	if (signal?.aborted) return null;

	let lastPayload: ClaudeUsageResponse | null = null;
	let lastOrgId: string | undefined;
	let lastFetchedAt = 0;
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		try {
			const response = await ctx.fetch(url, { headers, signal });
			const fetchedAt = Date.now();
			const orgId = response.headers.get("anthropic-organization-id")?.trim() || undefined;
			lastOrgId = orgId ?? lastOrgId;

			if (!response.ok) {
				const retryable = isRetryableStatus(response.status);
				const retryAfter = response.headers.get("retry-after");
				const delayMs = nextRetryDelayMs(attempt, retryAfter, deadlineAt);
				ctx.logger?.warn("Claude usage fetch failed", {
					status: response.status,
					statusText: response.statusText,
					attempt,
					willRetry: retryable && delayMs !== undefined,
				});
				if (response.status === 403) throw new UsageAccessDeniedError("anthropic");
				if (!retryable) return null;
				if (delayMs === undefined && retryAfter?.trim())
					ctx.onRetryAfter?.(fetchedAt + retryDelayMs(attempt, retryAfter));
				if (!(await waitBeforeRetry(delayMs, signal, ctx.retryWait))) break;
				continue;
			}

			const parsed = (await response.json()) as unknown;
			if (isRecord(parsed)) {
				const payload = parsed as ClaudeUsageResponse;
				lastPayload = payload;
				lastFetchedAt = fetchedAt;
				if (hasUsageData(payload)) return { payload, orgId, fetchedAt };
			}

			const delayMs = nextRetryDelayMs(attempt, null, deadlineAt);
			ctx.logger?.warn("Claude usage response missing usage data", {
				attempt,
				willRetry: delayMs !== undefined,
			});
			if (!(await waitBeforeRetry(delayMs, signal, ctx.retryWait))) break;
		} catch (error) {
			if (error instanceof UsageAccessDeniedError) throw error;
			if (isAbortError(error, signal)) return null;
			const delayMs = nextRetryDelayMs(attempt, null, deadlineAt);
			ctx.logger?.warn("Claude usage fetch error", {
				error: String(error),
				attempt,
				willRetry: delayMs !== undefined,
			});
			if (!(await waitBeforeRetry(delayMs, signal, ctx.retryWait))) break;
		}
	}

	return lastPayload ? { payload: lastPayload, orgId: lastOrgId, fetchedAt: lastFetchedAt } : null;
}

interface ClaudeProfile {
	uuid?: string;
	email?: string;
	account?: {
		uuid?: string;
		email?: string;
	};
}

function extractProfileIdentity(profile: ClaudeProfile | null): { accountId?: string; email?: string } {
	if (!profile || !isRecord(profile)) return {};
	const account = isRecord(profile.account) ? profile.account : undefined;
	return {
		accountId:
			(typeof profile.uuid === "string" && profile.uuid.trim() ? profile.uuid.trim() : undefined) ??
			(typeof account?.uuid === "string" && account.uuid.trim() ? account.uuid.trim() : undefined),
		email:
			(typeof profile.email === "string" && profile.email.trim() ? profile.email.trim() : undefined) ??
			(typeof account?.email === "string" && account.email.trim() ? account.email.trim() : undefined),
	};
}

async function fetchProfile(
	baseUrl: string,
	headers: Record<string, string>,
	ctx: UsageFetchContext,
	signal?: AbortSignal,
): Promise<ClaudeProfile | null> {
	if (signal?.aborted) return null;
	const url = `${baseUrl}/profile`;
	try {
		const response = await ctx.fetch(url, { headers, signal });
		if (!response.ok) return null;
		const payload = (await response.json()) as unknown;
		return isRecord(payload) ? (payload as ClaudeProfile) : null;
	} catch (error) {
		if (isAbortError(error, signal)) return null;
		ctx.logger?.debug("Claude profile fetch error", { error: String(error) });
		return null;
	}
}

function buildUsageAmount(utilization: number | undefined): UsageAmount | undefined {
	if (utilization === undefined) return undefined;
	const clamped = Math.min(Math.max(utilization, 0), 100);
	const usedFraction = clamped / 100;
	return {
		used: clamped,
		limit: 100,
		remaining: Math.max(0, 100 - clamped),
		usedFraction,
		remainingFraction: Math.max(0, 1 - usedFraction),
		unit: "percent",
	};
}

function buildUsageStatus(usedFraction: number | undefined): UsageStatus | undefined {
	if (usedFraction === undefined) return undefined;
	if (usedFraction >= 1) return "exhausted";
	if (usedFraction >= 0.9) return "warning";
	return "ok";
}

function buildUsageLimit(args: {
	id: string;
	label: string;
	windowId: string;
	windowLabel: string;
	durationMs: number;
	bucket: ParsedUsageBucket | undefined;
	provider: "anthropic";
	tier?: string;
	shared?: boolean;
}): UsageLimit | null {
	if (!args.bucket) return null;
	const amount = buildUsageAmount(args.bucket.utilization);
	if (!amount) return null;
	const window: UsageWindow = {
		id: args.windowId,
		label: args.windowLabel,
		durationMs: args.durationMs,
		...(args.bucket.resetsAt !== undefined ? { resetsAt: args.bucket.resetsAt } : {}),
	};
	return {
		id: args.id,
		label: args.label,
		scope: {
			provider: args.provider,
			windowId: args.windowId,
			tier: args.tier,
			shared: args.shared,
		},
		window,
		amount,
		status: buildUsageStatus(amount.usedFraction),
	};
}

async function fetchClaudeUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== "anthropic") return null;
	const credential = params.credential;
	if (credential.type !== "oauth" || !credential.accessToken) return null;

	const baseUrl = normalizeClaudeBaseUrl(params.baseUrl);
	const url = `${baseUrl}/usage`;
	const headers: Record<string, string> = {
		...CLAUDE_HEADERS,
		"user-agent": `claude-cli/${getClaudeCodeVersion()} (external, cli)`,
		authorization: `Bearer ${credential.accessToken}`,
	};

	const payloadResult = await fetchUsagePayload(url, headers, ctx, params);
	if (!payloadResult || !isRecord(payloadResult.payload)) return null;
	const { payload } = payloadResult;
	// Limits are per organization, and one account can sign in to several of them.
	const orgId = payloadResult.orgId ?? credential.organizationId;

	const fiveHour = parseBucket(payload.five_hour);
	const sevenDay = parseBucket(payload.seven_day);
	const sevenDayOpus = parseBucket(payload.seven_day_opus);
	const sevenDaySonnet = parseBucket(payload.seven_day_sonnet);

	const limits = [
		buildUsageLimit({
			id: "anthropic:5h",
			label: "Claude 5 Hour",
			windowId: "5h",
			windowLabel: "5 Hour",
			durationMs: FIVE_HOURS_MS,
			bucket: fiveHour,
			provider: "anthropic",
			shared: true,
		}),
		buildUsageLimit({
			id: "anthropic:7d",
			label: "Claude 7 Day",
			windowId: "7d",
			windowLabel: "7 Day",
			durationMs: SEVEN_DAYS_MS,
			bucket: sevenDay,
			provider: "anthropic",
			shared: true,
		}),
		buildUsageLimit({
			id: "anthropic:7d:opus",
			label: "Claude 7 Day (Opus)",
			windowId: "7d",
			windowLabel: "7 Day",
			durationMs: SEVEN_DAYS_MS,
			bucket: sevenDayOpus,
			provider: "anthropic",
			tier: "opus",
		}),
		buildUsageLimit({
			id: "anthropic:7d:sonnet",
			label: "Claude 7 Day (Sonnet)",
			windowId: "7d",
			windowLabel: "7 Day",
			durationMs: SEVEN_DAYS_MS,
			bucket: sevenDaySonnet,
			provider: "anthropic",
			tier: "sonnet",
		}),
	].filter((limit): limit is UsageLimit => limit !== null);

	if (limits.length === 0) return null;
	const identity = extractUsageIdentity(payload, payloadResult.orgId);
	let accountId = identity.accountId ?? credential.accountId;
	let email = identity.email ?? credential.email;
	if ((!accountId || !email) && !params.signal?.aborted) {
		const profileIdentity = extractProfileIdentity(await fetchProfile(baseUrl, headers, ctx, params.signal));
		accountId = accountId ?? profileIdentity.accountId;
		email = email ?? profileIdentity.email;
	}

	const report: UsageReport = {
		provider: params.provider,
		// When usage was answered, not when the profile lookup above finished: a
		// refusal received in between is newer than this report.
		fetchedAt: payloadResult.fetchedAt,
		limits,
		metadata: {
			endpoint: url,
			...(accountId ? { accountId } : {}),
			...(email ? { email } : {}),
			...(orgId ? { orgId } : {}),
		},
		raw: payload,
	};

	return report;
}

export const claudeUsageProvider: UsageProvider = {
	id: "anthropic",
	resolveUsageBaseUrl: params => normalizeClaudeBaseUrl(params.baseUrl),
	fetchUsage: fetchClaudeUsage,
	supports: params => params.provider === "anthropic" && params.credential.type === "oauth",
};

export const claudeRankingStrategy: CredentialRankingStrategy = {
	findWindowLimits(report) {
		const primary = report.limits.find(l => l.id === "anthropic:5h");
		const secondary = report.limits.find(l => l.id === "anthropic:7d");
		return { primary, secondary };
	},
	windowDefaults: { primaryMs: 5 * 60 * 60 * 1000, secondaryMs: 7 * 24 * 60 * 60 * 1000 },
};
