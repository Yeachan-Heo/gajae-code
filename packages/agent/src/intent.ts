/**
 * Zero-dependency leaf exporting the model-facing tool intent field constants.
 *
 * Kept separate from `./agent-loop` and `./index` so schema and contract
 * validators can reference `INTENT_FIELD` without loading the agent runtime
 * or provider SDKs.
 */

export const INTENT_FIELD = "intent";

/** Pre-rename tracing field still present in persisted base-version sessions. */
export const LEGACY_INTENT_FIELD = "_i";
