/** Maximum retained completed terminal-scope reservations. */
export const MAX_DURABLE_TERMINAL_RESERVATIONS = 256;

/** Maximum retained evicted-key tombstones in the durable replay window. */
export const MAX_RETAINED_TERMINAL_KEY_TOMBSTONES = 4096;

/** CommandId:turnId pair accepted as an exact SDK run binding. */
export const EXPECTED_SDK_RUN_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** Host capability advertising token-bound terminal abort validation. */
export const TERMINAL_ABORT_EXPECTED_RUN_TOKEN_CAPABILITY = "terminal_abort_expected_sdk_run_token_v1";
