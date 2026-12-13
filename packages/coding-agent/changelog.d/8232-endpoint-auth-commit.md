### Fixed

- Return a retryable `busy` error when provider credentials change before a credentialless endpoint setting is saved, preserving the existing provider configuration (#8232).
