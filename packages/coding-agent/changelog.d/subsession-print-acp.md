### Added

- Print (`gjc -p`) and ACP parent sessions can now own hosted GJC children through the same authenticated Broker parent enrollment. Print keeps text/JSON stdout limited to assistant output and requires `--allow-persisted-children` consent for `--no-session`. ACP sessions remain live when the editor socket disconnects, and ACP tool updates publish namespaced child handles and `gjc attach <sessionId>` targets under `_meta.gjcSubsession` without mixing child deltas into parent responses.
- Runtime-only API keys and credential selectors now travel from a parent to its hosted child as an AES-256-GCM sealed field inside the signed inherited context and are applied only after installation; child-only capabilities such as permission/fs/terminal bridges are reported instead of being silently delegated.

### Changed

- Nested hosted children inherit their root session id and depth through signed inherited context. All descendants count against the root's four-host budget, and descendants beyond the two-level depth cap receive a typed capacity refusal until confirmed release.
