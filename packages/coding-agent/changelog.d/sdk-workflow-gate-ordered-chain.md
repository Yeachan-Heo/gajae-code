### Fixed

- Exempt `workflow.gate_answer` and `workflow.plan_approve` from the ordered SDK control chain so workflow gate responses reach a waiting turn even while an earlier ordered control (such as `model.set`) is waiting for the turn to settle, while serializing per-gate terminalization proof preparation and scoping proof cleanup by invocation owner so concurrent same-gate rejections cannot clear another answer's proof.
