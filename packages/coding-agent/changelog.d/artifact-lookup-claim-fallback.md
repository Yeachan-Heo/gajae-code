### Fixed

- Artifact reads by ID now fall back to the directory listing when a claim is unusable or names a filename that cannot exist on disk, instead of failing with `ENAMETOOLONG`.
- Saves and allocations whose artifact filename, claim path, or publication path cannot fit now leave any published ID claim empty, matching earlier versions. If claim publication itself cannot fit, the save still fails with the earlier error.
- Failed saves, synchronous publications, and named writes preserve a published ID claim when a malformed replacement receipt requires fail-closed handling, and a legacy writer fence rejects a write without changing the claim.
- Writing another numbered file for an ID that already has a named claim, including a named write, allocated synchronous publication, or managed output generation, now clears the claim first so reads report the ambiguous ID instead of hiding the other payload.
