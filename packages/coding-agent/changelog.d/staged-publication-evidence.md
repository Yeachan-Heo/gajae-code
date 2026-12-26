### Fixed

- File-backed streaming transcript writers now check the staged file against the original writer before publishing and expose the published identity for callers that need to verify the result. An uncertain publication failure is distinct from a confirmed refusal before publication.
