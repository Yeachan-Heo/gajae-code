### Fixed

- Separated model preset registry errors from models.yml configuration errors. Registry failures no longer block access to local or built-in model profiles. Only unknown profiles with a registry failure now throw a distinct registry error. This allows the CLI to continue working with configured profiles even when the preset registry is temporarily unavailable. (#8262)
