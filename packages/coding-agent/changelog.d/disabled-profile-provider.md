### Fixed

- When disabled providers are the only reason a profile has no usable default model, `model.profile.set` now returns `invalid_input` and suggests enabling a provider or choosing another profile. Missing credentials still prompt you to run `/login`.
