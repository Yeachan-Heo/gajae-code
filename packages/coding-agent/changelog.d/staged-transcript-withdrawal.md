### Fixed

- Close the Windows staging writer before strict publication, move retained Linux transcripts off the event loop, and reject incompatible local native addons before embedding them.
- Refuse writes to replaced or missing staging files and defer default-model promotion until publication is final.
- Keep staged outputs when the published session transcript cannot be withdrawn safely, including when another file replaces it with identical bytes.
