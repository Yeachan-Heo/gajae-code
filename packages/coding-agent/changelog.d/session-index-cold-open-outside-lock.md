### Performance

- A process that opens the SDK session index for reading, such as a `gjc sdk serve` relay, now parses and checksums the index before taking the machine-wide index lock, as host registration already does. Under the lock it only compares the bytes it prepared and reads rows appended since. On an install with a 15 MB index snapshot each new reader had held the lock for 0.3 to 0.5 seconds, which queued every other broker and host operation behind it.
