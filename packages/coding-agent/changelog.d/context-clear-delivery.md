### Fixed

- Noninteractive `/clear` and SDK `context.clear` now report a completed clear even if saving held IRC exchanges fails. The SDK returns `cleared: true` with a separate `warning`.
