### Fixed

- Stop the agent turn with a clear tool-admission error after repeated batches where every tool call is rejected by tool admission, instead of feeding the same rejection back to the model indefinitely (#8991).
