### Changed

- A shared session custom message (such as a monitor exit report or a TTSR reminder) whose transcript append is refused because the transcript was relocated before the write is no longer written again to the relocated transcript; the refusal is logged and the message is not retried. This reverses the re-publish described in 0.22.3, which shared session controls no longer support.
