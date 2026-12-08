### Performance

- Skip `String.prototype.normalize("NFC")` in `visibleWidthRaw()` when a string contains only ASCII code units (`<= 0x7f`, such as ANSI SGR/OSC/APC escape sequences and control characters), avoiding unnecessary Unicode normalization on ASCII terminal lines while preserving NFC width calculation for non-ASCII text.
