### Fixed

- Match Cloudflare AI Gateway hostnames case-insensitively when reading endpoint fields, so a base URL such as `https://Gateway.AI.Cloudflare.com/v1/Acct_1/Gw-1/anthropic` still decomposes into `accountId` and `gatewayId`. The path keeps matching case-sensitively, so a `/V1/` or `/Anthropic` spelling is not decomposed and its path is never rewritten.
