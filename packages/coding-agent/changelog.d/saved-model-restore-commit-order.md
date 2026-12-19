### Fixed

- An opt-in SDK saved-model restore (`refreshSavedModelProviders: true`) no longer builds its agent with a model resolved against a provider endpoint that a concurrent provider-setup commit had replaced. After such a commit it rebinds the exact selected model to the committed catalog, requiring a current-endpoint listing for discovered models. Startup fails instead if that is impossible or the commit's reload failed or left a models.yml config error (#8583).
- Disposing a model registry now settles a provider-setup commit reload whose write never completes, along with refreshes queued behind it.
