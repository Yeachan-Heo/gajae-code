### Fixed
- The native loader now installs the Tokio runtime only after a candidate addon passes version and capability validation. Rejecting a stale addon during fallback no longer leaves its runtime and Rayon pool alive alongside the accepted addon.
