### Changed

- Compaction summary and update-summary prompts now include a `## Verified findings` section recording `path:lines ->` source-backed findings (including `checked, no problem`) as unverified notes to re-check, so compaction keeps prior checks without treating carried-forward claims as proof; generated-summary output clipping also preserves Verified findings or fails explicitly instead of dropping them (#8784).
