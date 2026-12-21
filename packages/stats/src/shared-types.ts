/**
 * Shared type definitions consumed by both the server-side stats code and the
 * standalone client bundle. Keep this file free of any imports from server-only
 * packages (e.g. `@gajae-code/ai`, `bun:sqlite`) so the client can import it
 * without dragging server dependencies into its bundle.
 */

/**
 * Aggregated stats for a model, folder, or agent role.
 */
export interface AggregatedStats {
	/** Total number of requests */
	totalRequests: number;
	/** Number of successful requests */
	successfulRequests: number;
	/** Number of failed requests */
	failedRequests: number;
	/** Error rate (0-1) */
	errorRate: number;
	/** Total input tokens */
	totalInputTokens: number;
	/** Total output tokens */
	totalOutputTokens: number;
	/** Total cache read tokens */
	totalCacheReadTokens: number;
	/** Total cache write tokens */
	totalCacheWriteTokens: number;
	/** Cache hit rate (0-1) */
	cacheRate: number;
	/** Total cost */
	totalCost: number;
	/** Total premium requests */
	totalPremiumRequests: number;
	/** Average duration in ms */
	avgDuration: number | null;
	/** Average TTFT in ms */
	avgTtft: number | null;
	/** Average tokens per second (output tokens / duration) */
	avgTokensPerSecond: number | null;
	/** Time range */
	firstTimestamp: number;
	lastTimestamp: number;
}

/**
 * Stats grouped by model.
 */
export interface ModelStats extends AggregatedStats {
	model: string;
	provider: string;
}

/**
 * Stats grouped by folder.
 */
export interface FolderStats extends AggregatedStats {
	folder: string;
}

/** Agent role attributed from the session transcript. */
export type AgentRole = "default" | "executor" | "planner" | "architect" | "critic" | "other" | "unknown";

/** Stats grouped by the agent role that produced the assistant request. */
export interface AgentStats extends AggregatedStats {
	agent: AgentRole;
}

/**
 * Time series data point.
 */
export interface TimeSeriesPoint {
	/** Bucket timestamp (start of hour/day) */
	timestamp: number;
	/** Request count */
	requests: number;
	/** Error count */
	errors: number;
	/** Total tokens */
	tokens: number;
	/** Total cost */
	cost: number;
}

/**
 * Model usage time series data point (daily buckets).
 */
export interface ModelTimeSeriesPoint {
	/** Bucket timestamp (start of day) */
	timestamp: number;
	/** Model name */
	model: string;
	/** Provider name */
	provider: string;
	/** Request count */
	requests: number;
}

/**
 * Model performance time series data point (daily buckets).
 */
export interface ModelPerformancePoint {
	/** Bucket timestamp (start of day) */
	timestamp: number;
	/** Model name */
	model: string;
	/** Provider name */
	provider: string;
	/** Request count */
	requests: number;
	/** Average TTFT in ms */
	avgTtft: number | null;
	/** Average tokens per second */
	avgTokensPerSecond: number | null;
}

/**
 * Cost time series data point (daily buckets).
 */
export interface CostTimeSeriesPoint {
	/** Bucket timestamp (start of day) */
	timestamp: number;
	/** Model name */
	model: string;
	/** Provider name */
	provider: string;
	/** Total cost for this bucket */
	cost: number;
	/** Cost breakdown */
	costInput: number;
	costOutput: number;
	costCacheRead: number;
	costCacheWrite: number;
	/** Request count */
	requests: number;
}

/** First prompt-prefix layer the client changed relative to the previous request (mirrors `PromptPrefixChange`). */
export type PromptPrefixChange = "initial" | "append" | "model" | "tools" | "system" | "messages" | "options";

/** Prefix-miss count for one client-side cause. */
export interface CacheMissCause {
	change: PromptPrefixChange;
	/** Role of the rewritten or removed message when `change` is `messages`. */
	divergedRole: string | null;
	misses: number;
}

/**
 * Attribution of prompt-cache prefix misses for requests that carry prompt-prefix
 * telemetry. A prefix miss is a follow-up request whose cache read covers under
 * 10% of a prompt of at least 4096 tokens. Only provider/model pairs that have
 * reported a cache read at least once are tracked.
 */
export interface CacheMissAttribution {
	/** Follow-up requests (not the first of an agent) with prompt-prefix telemetry. */
	trackedRequests: number;
	prefixMisses: number;
	/** Misses where tools, the system prompt, already-sent messages, or serialization options changed. */
	clientCausedMisses: number;
	/** Misses on a pure append: the prefix was intact, so the provider evicted or rerouted. */
	providerSideMisses: number;
	/** Misses caused by switching provider/model, which never share a cache. */
	modelSwitchMisses: number;
	/** `clientCausedMisses / prefixMisses` (0 when there are no misses). */
	clientCausedShare: number;
	byCause: CacheMissCause[];
}

/**
 * Per-model initial-request prefix size and warm-start rate.
 * Counterpart to {@link CacheMissAttribution}, which filters out `prefix_change = 'initial'`.
 */
export interface InitialPrefixModelStats {
	provider: string;
	model: string;
	initialRequests: number;
	warmInitialRequests: number;
	warmStartRate: number;
	avgInitialInputTokens: number;
	medianInitialInputTokens: number;
	avgInitialCacheReadTokens: number;
}

/**
 * Aggregate initial-request (`prefix_change = 'initial'`) prefix and warm-start statistics.
 */
export interface InitialPrefixStats {
	initialRequests: number;
	warmInitialRequests: number;
	coldInitialRequests: number;
	warmStartRate: number;
	avgInitialInputTokens: number;
	medianInitialInputTokens: number;
	avgInitialCacheReadTokens: number;
	byModel: InitialPrefixModelStats[];
}

/**
 * Provider-failure cost over a window: how often requests fail or abort, and
 * how many prompt tokens the request right after a failure re-paid because it
 * missed the prompt cache entirely.
 */
export interface FailureReport {
	totalRequests: number;
	/** Requests with stop_reason `error` */
	erroredRequests: number;
	/** Requests with stop_reason `aborted` */
	abortedRequests: number;
	/** (errored + aborted) / total (0-1) */
	failureShare: number;
	/** Summed duration of errored and aborted requests, in ms */
	failedDurationMs: number;
	/** Non-failed requests that directly follow a failed one in the same session */
	postFailureRequests: number;
	/** Of those, requests that read nothing from cache on a cacheable prompt */
	postFailureFullMissRequests: number;
	/** Input tokens re-paid by those full-miss requests */
	postFailureFullMissTokens: number;
}

/**
 * Overall dashboard stats.
 */
export interface DashboardStats {
	overall: AggregatedStats;
	failures: FailureReport;
	byModel: ModelStats[];
	byFolder: FolderStats[];
	byAgent: AgentStats[];
	timeSeries: TimeSeriesPoint[];
	modelSeries: ModelTimeSeriesPoint[];
	modelPerformanceSeries: ModelPerformancePoint[];
	costSeries: CostTimeSeriesPoint[];
	cacheMissAttribution: CacheMissAttribution;
	/** Local session ownership counters, all-time (not the selected range); absent until one is recorded. */
	sessionOwnership?: SessionOwnershipStats;
}

/** Session ownership counter totals (single-owner design §2.9). Local only. */
export interface SessionOwnershipStats {
	/** Totals per counter name, in name order. */
	readonly counters: Readonly<Record<string, number>>;
	/** First and last time a process recorded counts, in ms since the epoch. */
	readonly firstAt: number;
	readonly lastAt: number;
	/**
	 * Process reports the totals come from (one per exiting process that counted anything). A counter
	 * missing from `counters` was not counted by any of them; a missing `sessionOwnership` is not zero.
	 */
	readonly reports: number;
	/** The same per gjc version, so one release's counts can be read apart from another's. */
	readonly byVersion: Readonly<
		Record<string, { readonly reports: number; readonly counters: Readonly<Record<string, number>> }>
	>;
}

/**
 * Behavior time-series point (daily bucket, per responding model).
 */
export interface BehaviorTimeSeriesPoint {
	/** Bucket timestamp (start of day) */
	timestamp: number;
	/** Responding model ("unknown" if user msg never got a reply) */
	model: string;
	/** Responding provider */
	provider: string;
	/** Number of user messages in bucket */
	messages: number;
	/** Total yelling sentences in bucket */
	yelling: number;
	/** Total profanity hits in bucket */
	profanity: number;
	/** Total anguish signal in bucket */
	anguish: number;
	/** Total corrective-negation hits in bucket */
	negation: number;
	/** Total user-repeating-themselves hits in bucket */
	repetition: number;
	/** Total second-person blame hits in bucket */
	blame: number;
	/** Total characters in bucket */
	chars: number;
}

export interface BehaviorOverallStats {
	totalMessages: number;
	totalYelling: number;
	totalProfanity: number;
	totalAnguish: number;
	totalNegation: number;
	totalRepetition: number;
	totalBlame: number;
	totalChars: number;
	firstTimestamp: number;
	lastTimestamp: number;
}

/**
 * Per-model behavioral aggregate over the active range.
 */
export interface BehaviorModelStats {
	model: string;
	provider: string;
	totalMessages: number;
	totalYelling: number;
	totalProfanity: number;
	totalAnguish: number;
	totalNegation: number;
	totalRepetition: number;
	totalBlame: number;
	totalChars: number;
	lastTimestamp: number;
}

export interface BehaviorDashboardStats {
	overall: BehaviorOverallStats;
	byModel: BehaviorModelStats[];
	behaviorSeries: BehaviorTimeSeriesPoint[];
}
