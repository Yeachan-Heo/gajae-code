/**
 * Pure zero-dependency leaf for user-facing thinking effort levels.
 *
 * Kept separate from `./model-thinking` so CLI flag definitions can import
 * `THINKING_EFFORTS` without pulling in model pricing, compatibility helpers,
 * retry utilities, or `bun:sqlite`.
 */

/** User-facing thinking levels, ordered least to most intensive. */
export const enum Effort {
	Minimal = "minimal",
	Low = "low",
	Medium = "medium",
	High = "high",
	XHigh = "xhigh",
	Max = "max",
	/** Opt-in long-running mode; not a reasoning depth. */
	Persistent = "persistent",
}

export type StandardEffort = Exclude<Effort, Effort.Persistent>;

export const THINKING_EFFORTS: readonly Effort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
	Effort.Persistent,
];

/** Ordered reasoning depths; excludes opt-in modes such as Persistent. */
export const STANDARD_THINKING_EFFORTS: readonly StandardEffort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
];
