/** Maximum retained completed terminal-scope reservations. */
export const MAX_DURABLE_TERMINAL_RESERVATIONS = 256;

/** Maximum retained evicted-key tombstones in the durable replay window. */
export const MAX_RETAINED_TERMINAL_KEY_TOMBSTONES = 4096;

/** CommandId:turnId pair accepted as an exact SDK run binding. */
export const EXPECTED_SDK_RUN_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
