### Fixed

- Venice model discovery now reads advertised reasoning levels and completion limits, sends `none` for explicit Off when supported, and honors an advertised `none` default.
- Venice discovery caches are refreshed once after upgrade so cached rows pick up the new reasoning and completion-limit metadata; when that refresh fails, a same-context prior cache row remains available only as stale fallback without being rewritten under the new identity.
