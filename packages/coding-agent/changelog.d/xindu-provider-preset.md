### Added

- Added an opt-in `xindu` provider preset (alias: `xindu-xyz`) via `gjc setup provider --preset xindu` or `/provider add --preset xindu`, referencing `XINDU_API_KEY` and discovering chat models live from `https://xindu.xyz/v1/models`. Claude-prefixed rows stay on Chat Completions unless the row advertises Anthropic Messages and no Chat Completions endpoint (such as `["anthropic"]` or `["openai-responses", "anthropic"]`), in which case it routes to `anthropic-messages`.

### Fixed

- OpenAI `/v1/models` setup probes and runtime discovery enforce same-origin HTTP redirects (`redirect: "manual"`), refusing cross-origin, port-change, and HTTPS-to-HTTP downgrade redirects before forwarding bearer credentials or custom provider headers.
- OpenAI `/v1/models` discovery filters rows advertising a non-empty `supported_endpoint_types` array to chat-compatible endpoints (including Anthropic Messages routes) and retires stale dynamic chat entries when a refreshed catalog excludes them, including catalogs left with no chat rows for every provider that shares the models-list parser.
- Discovery caches written before the chat-only endpoint-type admission policy are invalidated on upgrade and refused by offline recovery.
