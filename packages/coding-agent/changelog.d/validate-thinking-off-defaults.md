### Fixed

- Reject a default of Off when a model, override, or registry preset explicitly disallows turning thinking off. The models.yml editor schema now also rejects a simultaneous default effort and default Off.
- Preserve a verified registry anti-rollback checkpoint when upgrade recovery rejects a legacy cached preset default.
- Keep independently verified older registry generations and their pinned selections usable while a legacy revision remains as a separate anti-rollback floor.
