### Fixed

- Opening or returning to an Agent Hub transcript no longer freezes when a component requests a synchronous repaint while entries are being built, such as an IRC tool card linking to an incoming IRC message. Repaint requests raised during entry construction are now deferred until the build finishes instead of recursively rebuilding the same transcript.
