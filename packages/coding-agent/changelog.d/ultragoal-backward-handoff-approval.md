# Fix ultragoal backward handoff execution approval authentication

### Fixes

- Fixed "execution approval has unsupported upstream lineage" error when attempting to publish execution approval for ralplan after a backward handoff from ultragoal (#8329). The validation now accepts ultragoal as a valid upstream lineage alongside deep-interview, returning ordinary (non-crystal) execution approval lineage for ultragoal upstream sources. This enables fresh approval prompts for amended finals after ultragoal → ralplan backward handoffs.
