### Fixed

- Saved-model restore after a provider-setup commit no longer silently starts on a different model id; a commit that interrupts the restore now fails closed on the saved selector.
- Setup provider onboarding retries a rejected lazy `model-registry` import instead of memoizing the failure, now covered through a testable retry loader.