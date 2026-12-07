### Fixed

- A model registry opened with a relative models path now resolves it once, when it is created, so the reload after a custom profile save, rename or delete (and the model cache beside it) reads the file the write went to even if the process changed its working directory meanwhile (#8228).
