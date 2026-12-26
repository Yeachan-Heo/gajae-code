### Fixed

- A hosted child's OAuth credential inspection now answers "no credential" for a provider outside the single persisted row its parent bound, instead of aborting the child while provider registration, model discovery or usage attribution probe that provider.