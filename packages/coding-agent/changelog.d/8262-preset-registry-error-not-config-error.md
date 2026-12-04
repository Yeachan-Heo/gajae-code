### Fixed

- A model preset registry or `models.yml` load failure no longer blocks profiles that are still available locally or built in. `model_profile_registry_error` is now returned only when the requested profile is missing while the registry is degraded, and its message no longer blames `models.yml` alone. (#8262)
