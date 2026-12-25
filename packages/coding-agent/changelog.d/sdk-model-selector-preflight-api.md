### Added
- Exposed the sessionless read-only model selector preflight as the public SDK API `resolveModelSelectorPreflight` (`MODEL_SELECTOR_PREFLIGHT_API_VERSION`), sharing the `gjc sdk model resolve` semantics, cancellation, static availability, and explicit unverified/rejected outcomes without creating a session, opening credentials, contacting providers, or writing GJC state.
