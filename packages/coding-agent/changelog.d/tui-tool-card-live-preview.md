### Fixed

- Keep pending tool cards visible in long transcripts instead of replacing them with a synthesized `running…` row.
- Bound streaming tool previews to the renderer's settled-safe card shape while keeping live tail output and card chrome visible, so tool settlement no longer leaves frontier gaps.
- Match Write/SSH/Eval/Vim preview heights and boundaries across streaming, resize, expand, and settled states, preserve failure-envelope results in settled error card grammar, and avoid shrinking an Eval result card to an empty component.
