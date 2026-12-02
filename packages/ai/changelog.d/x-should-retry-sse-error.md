### Fixed

- An Anthropic `error` event on an HTTP-200 stream now keeps the response headers, so `x-should-retry: false` on that response also stops the provider retry loop (#7917).
