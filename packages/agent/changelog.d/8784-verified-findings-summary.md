### Changed

- Compaction summary and update-summary prompts now include a `## Verified findings` section recording `path:lines ->` what was checked (including `checked, no problem`) and tell the resumed agent not to re-read verified lines unless it must quote them, so compaction keeps prior verification instead of losing it (#8784).
