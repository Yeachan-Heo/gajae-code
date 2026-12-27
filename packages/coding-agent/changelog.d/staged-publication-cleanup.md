### Fixed

- Failed forks on custom non-file session storage adapters now roll back the published transcript through the adapter instead of leaving it behind.
- Bounded default-selection cleanup now removes its generated temp file only while the confirmed published identity still matches, preserving replacements.
- The staged-writer link-fallback publication test is skipped on Windows where the native link fallback is unavailable.
