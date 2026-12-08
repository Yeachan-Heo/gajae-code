### Performance

- Wired the Unix native `TtyWriter.pending()` byte counter into the TUI animation scheduler's backpressure probe so decorative 16ms/80ms animation ticks are suppressed while terminal output is congested instead of reading an always-zero `process.stdout.writableLength`.
