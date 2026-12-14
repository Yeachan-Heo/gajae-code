### Fixed

- Keep Deep Interview question metadata available during prompt cleanup. Retry a failed workflow lookup before automatic continuation and stop if the next question cannot be recorded.
- Allow `gjc deep-interview` to initialize an empty activation or repeat an identical pristine seed. Preserve recorded answers, audit progress and inactive state; use a fresh session for a new interview.
- Reject Deep Interview state belonging to a different session or workflow before continuing or recording answers. Recognize an empty activation through a symlink to the same project.
