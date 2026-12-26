### Fixed

- After a provider-setup commit interrupts a saved-model restore, a durable preset recovery (`modelProfile.default`) that already selected the same provider/id keeps that selection and exact-rebinds it; a different model chosen by late recovery still fails closed, even when no restore acquisition recorded a selection generation (#8583).
