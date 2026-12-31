### Added

- Add an opt-in typed decision-model client in `packages/ai` with OpenAI Decisions (`POST /v1/decisions`) and TypeSafe System One (`POST /v1/systemone`) backends. It returns validated predicate, choice, score or refusal answers in question order, reuses provider credential and base-URL resolution, batches OpenAI requests above 400 questions, and enforces redaction, timeout/abort, response-size limits, redirect refusal and strict response validation without exposing raw response bodies or keys, by [@snowykr](https://github.com/snowykr).
