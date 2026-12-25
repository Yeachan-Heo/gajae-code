### Fixed

- Explicit `Off` thinking remains distinct from unset/`Inherit` when coding-agent builds provider requests, so Copilot models that advertise `none` receive `reasoning.effort: "none"` while omitted effort stays omitted and models without advertised off support never receive a fabricated `none`.
