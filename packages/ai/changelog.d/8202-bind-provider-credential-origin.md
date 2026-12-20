### Fixed

- Bind legacy unbound stored credentials to their pre-move origin during provider replacements so a stored key is never sent to a new endpoint, and keep broker-restricted local-inference rows excluded from broker origin binding.
