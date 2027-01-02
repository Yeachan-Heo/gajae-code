### Fixed

- Agent Hub hosted steer now reconciles the selected child after a pending send settles even when the child's new turn replaced the run and the steer was rejected, preserving the draft instead of leaving the detail stale. Reselecting an already selected hosted child reattaches a lost detail.
