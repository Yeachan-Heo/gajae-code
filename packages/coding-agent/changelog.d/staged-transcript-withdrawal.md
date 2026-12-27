### Fixed

- Refuse writes to replaced or missing staging files and defer default-model promotion until publication is final.
- Keep staged outputs when the published session transcript cannot be withdrawn safely, including when another file replaces it with identical bytes.
