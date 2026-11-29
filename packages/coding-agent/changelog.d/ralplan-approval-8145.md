### Fixed

- Ralplan execution approval now accepts translated ask labels through structural marking (is_approval_option field) instead of relying on English text matching, allowing internationalized approval workflows.
- Ralplan execution approval now accepts explicit chat approval messages containing exactly "Approve execution via ultragoal" (case-insensitive) when approval is pending, enabling faster human approval during skill handoffs.
