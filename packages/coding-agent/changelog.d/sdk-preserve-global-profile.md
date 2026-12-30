### Added

- Added the `preserveGlobalProfile` option to SDK session-scoped `model.select`: it keeps the durable global profile, shared `Settings` role bindings, and sibling sessions unchanged while recording the selected model and thinking level as the session's resume default and `model_selection` default chain.

### Fixed

- Session state and cold rollback snapshots now carry the verified plain transcript baseline, so a preserved model selection on the restored transcript succeeds while a peer edit between capture and restore is still refused.
- Memory-guard recovery promotion now binds the plain transcript baseline to the published transcript bytes, so the resumed session accepts a preserved selection after promotion while a changed or unverified promoted transcript is still refused.
- The explicit append path for preserved model selections tolerates Windows close-time timestamp finalization without adopting a peer edit.
