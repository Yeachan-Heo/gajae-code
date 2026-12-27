### Fixed

- SDK WebSocket clients now settle hello and request promises outside the message callback, keeping loopback framing intact when control responses overlap streamed tool updates and preventing protocol close 1002.
