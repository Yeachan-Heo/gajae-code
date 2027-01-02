### Fixed

- Artifact reads by ID now fall back to the directory listing when a claim is unusable or names a filename that cannot exist on disk, instead of failing with `ENAMETOOLONG`.
- Saves whose artifact filename, claim path, or publication path cannot fit now leave the ID claim empty, matching earlier versions.
- Writing another numbered file for an ID that already has a named claim now clears the claim first, so reads report the ambiguous ID instead of hiding the other payload.
