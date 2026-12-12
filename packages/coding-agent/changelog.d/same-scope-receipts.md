### Fixed

- Fixed concurrent sessions in the same project on macOS stopping with a false transcript identity mismatch when another session published or retired a cleanup receipt (#8182). A change to the session's own transcript still stops the write.
