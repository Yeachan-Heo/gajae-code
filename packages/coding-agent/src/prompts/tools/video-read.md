Inspect metadata, frames, and audio segments from videos attached to or read in this conversation.

<instruction>
- Only videos attached to this conversation can be inspected. Identify them by the opaque `video_id` from the attachment; never pass a filesystem path as `video_id`.
- Use `action: "metadata"` to read duration, resolution, frame rate, and whether an audio track exists.
- Use `action: "read"` with `start_seconds` and `end_seconds` to extract a segment.
- Set `modalities` to `["frames"]`, `["audio"]`, or both. Frames require `frames.fps` and accept optional `crop` and `size`; audio requires the video to have an audio track.
- Keep requested intervals short and frame rates modest so the inline media budget is not exceeded. If a read reports that it exceeded the limit, retry with a shorter interval or smaller frames.
</instruction>

<output>
Returns a short text summary of the metadata or extracted media. Extracted frames and audio are attached separately by the client; raw media is never rendered as text.
</output>
