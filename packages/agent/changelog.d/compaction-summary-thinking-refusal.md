### Fixed

- Compaction, turn-prefix, and branch summaries no longer paste assistant thinking blocks (including redacted ones) into the summarization request. The serialized transcript carried every thinking block verbatim as `[Assistant thinking]: ...`, and the resume preamble described the summary as another model's thinking process, so Anthropic rejected post-compaction requests with `Refusal (reasoning_extraction)`. The serializer now omits thinking content, and the preamble frames the summary as the compacted earlier part of this conversation (#8204).
