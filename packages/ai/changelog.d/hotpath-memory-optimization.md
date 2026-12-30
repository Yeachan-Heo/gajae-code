### Changed

- Skip doomed `JSON.parse` exceptions on incomplete payloads in `parseStreamingJson` and geometrically throttle intermediate `toolcall_delta` partial JSON reparsing across Anthropic, Amazon Bedrock, OpenAI Completions, and OpenAI Responses providers while always finalizing exact arguments on block completion, abort, error, or incomplete/EOF termination.
