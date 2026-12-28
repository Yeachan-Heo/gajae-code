### Fixed

- Failed forks on non-file session storage adapters now roll back the published transcript only through writer-bound exact cleanup, preserving replacements and leaving the transcript in place when ownership cannot be conditionally established.
- Bounded default-selection cleanup now removes its generated temp file only while the confirmed published identity still matches, preserving replacements.
- The staged-writer link-fallback publication test is skipped on Windows where the native link fallback is unavailable.
