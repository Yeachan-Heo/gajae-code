### Fixed

- `provider.endpoint.set` saves a non-loopback vLLM or SGLang address that has no key instead of refusing it with `credential_required`. Since keys are bound to the address they are saved for, no key could be stored before the address, so such a server could not be set up with a stored key at all. The entry is saved without `auth: none`: nothing is requested there until a key resolves for it, and a key saved with `auth.apiKey.store` binds to the new address. An entry that lists its own models is still refused, since it cannot load without a credential source (#8436).
