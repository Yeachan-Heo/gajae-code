### Performance

- Add exact length and literal prechecks plus a jump-scan bare AWS secret key matcher in `packages/utils/src/crash-redaction.ts`, and pre-compile credential container assignment regexes, eliminating redundant global regex scans on short strings and credential-free text while preserving identical redaction output.
