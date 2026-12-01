### Fixed

- A context clear that fails before its context-clear root is saved, for example because flushing the transcript fails, no longer empties the live conversation while the transcript and extensions such as the `ooo` bridge keep the old one. The live conversation is now cleared only once the clear takes effect, which is also when `session_context_clear` fires.
