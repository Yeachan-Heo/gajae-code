### Performance

- Implement `sendSerializedFrame` on the notifications bus SDK transport adapter and route `turn_stream` observer fan-out through `sendFrameToCapabilities`, serializing each streamed turn frame once per delta across all observing connections instead of once per observer.
