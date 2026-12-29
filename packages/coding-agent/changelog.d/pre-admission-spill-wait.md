### Fixed

- With experimental pre-admission artifact spill enabled, a stalled save no longer blocks later messages indefinitely. The original tool result stays inline on timeout, saturation or when it exceeds the 10 MiB storage limit. Optional spills cannot occupy all terminal output storage slots, and a sink refused before publication retains its capped output for a later dump.
- Capped output artifacts keep a contiguous UTF-8 prefix even when a later chunk would fit the space left by a split character.
