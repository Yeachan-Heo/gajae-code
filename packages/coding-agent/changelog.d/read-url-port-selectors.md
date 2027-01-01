### Fixed

- URL reads now keep a `host:port` authority instead of parsing the port as a line selector for IPv4, IPv6, userinfo, and scheme-less `www.` URLs. A colon in the URL authority is always the port; line ranges still work after a path or port, and a bare host URL uses `https://example.com/:80` for line selection.
