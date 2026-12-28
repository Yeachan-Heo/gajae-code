### Fixed

- CLI resume can recover a provider configuration left unpublished by an interrupted setup without requiring a separate manual refresh. An active setup still prevents unrelated fallback.

- After a provider-setup commit interrupts a saved-model restore, a durable preset recovery (`modelProfile.default`) that already selected the same provider/id keeps that selection and exact-rebinds it; a different model chosen by late recovery still fails closed, even when no restore acquisition recorded a selection generation (#8583).
