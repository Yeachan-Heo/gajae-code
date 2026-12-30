### Changed

- Sampled video frames now work for every image-capable, tool-calling model, not only GPT-6.3 Astra on Codex. Any provider that accepts images carries timestamped preview and follow-up `video_read` frames through its regular image path, including tool-result images where supported; providers whose API cannot place images in tool results keep their existing image handling.
- Native OpenAI Responses video references and audio support are unchanged for GPT-6.3 Astra. Other models and proxies use local `video_read` and sampled frames, and models without verified audio support are told that sound was not included.
