### Added

- Add OpenGateway as a `DecisionClient` backend using System One requests on `/v1/decisions` and reusing the existing `opengateway` provider id, default base URL (plus captured `OPENGATEWAY_BASE_URL` routing) and `OPENGATEWAY_API_KEY`/`AuthStorage` resolution.
- Accept JSON object or array evidence in `DecisionClient` requests, with recursive redaction of every string value and object key before sending, and `--model` plus OpenGateway support in the decision-client live-check script.

### Changed

- Apply per-endpoint question limits: 400 for OpenAI's default endpoint, 64 for OpenGateway, no count limit for TypeSafe, and a conservative 64 for unknown custom endpoints; callers can lower the limit with `maxQuestionsPerRequest`, and HTTP 400 responses are never retried blindly.
- Fail cross-batch decision calls explicitly with `model_mismatch` when batches report different model names, and strengthen tests for service-specific choice/score criteria, score legends, confidence, usage fields, extra response fields, error envelopes and refusal support.
