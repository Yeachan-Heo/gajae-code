### Fixed

- The first request after a compaction no longer draws an HTTP 400 `Invalid signature in thinking block` on Anthropic models. The turns kept after the summary carry thinking signed over the messages the summary replaced, and the provider always rejected it; the request was then retried without that thinking. Kept turns are now flagged when the session context is built, so the provider leaves their thinking out of the first request. The stored transcript and the in-memory messages are unchanged, and the signature retry stays as the fallback.
