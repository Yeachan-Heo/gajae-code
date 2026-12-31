Inspect metadata, frames, and audio segments from videos attached to or read in this conversation.

<instruction>
- Use only the opaque `video_id` from a video attachment or a successful workspace `read` in this conversation; never pass a filesystem path as `video_id`.
- Use `action: "metadata"` to read duration, resolution, frame rate, and whether an audio track exists.
- Use `action: "read"` with `start_seconds` and `end_seconds` to extract a segment.
- Set `modalities` to `["frames"]`, `["audio"]`, or both. Frames require `frames.fps` and accept optional `crop` and `size`; audio requires the video to have an audio track. Request audio only when hearing the sound is useful and the current model supports audio input; omit `frames` for audio-only reads.
- On a verified Gemini Google API route the full video is attached inline; otherwise automatic previews are sparse and visual only, and audio is never attached automatically. Use `video_read` to inspect a short interval, sample the original file between previews, inspect a crop, or retrieve sound explicitly only when the current model supports audio input; otherwise the result states that sound was not included. `modalities` defaults to `["frames"]` and `frames` defaults to `{ "fps": 1 }` when frames are requested. Choose an interval and rate that yield at most 12 frames per call.
- Keep requested intervals short and frame rates modest so the inline media budget is not exceeded. If a read reports that it exceeded the limit, retry with a shorter interval or smaller frames.
</instruction>

<output>
Returns a short text summary of the metadata or extracted media. Extracted frames and audio are attached separately by the client; raw media is never rendered as text.
</output>
