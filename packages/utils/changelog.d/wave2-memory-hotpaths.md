### Changed

- Defer `process.stdout.fd` and `fstatSync` resolution inside `createProcessStdoutEpipeClassifier` until first fallback attribution so CLI fast paths avoid eager `node:stream` / `WriteStream` initialization.
