# Spotlight verification scenarios

These 12 JSON files are the fixed scenarios for issue #9115. Each file records:

- `startingState`: literal files, deterministic line generators (`kind: "lines"` with
  `template`, `overrides`, optional `marks`), and optional generated file trees.
- `prompts`: the exact user prompt(s), in order.
- `checks`: scripted pass/fail checks (`command`, `answerContainsAllGroups`,
  `answerNotContains`, `fileContains`).
- `replay`: the fixed tool output sample and query context used by
  `scripts/spotlight-replay.ts` (`toolKind`, output, intent, search terms,
  known relevant lines/patterns, and known error lines).

Scenarios and thresholds are not tuned after results are seen. `scripts/spotlight-scenarios-lib.ts`
materializes both starting state and replay outputs.
