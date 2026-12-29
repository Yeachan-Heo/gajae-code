### Fixed

- With experimental pre-admission artifact spill enabled, a stalled save no longer blocks later messages indefinitely. The original tool result stays inline on timeout or saturation. Optional spills cannot occupy all terminal output storage slots, and a sink refused before publication retains its capped output for a later dump.
