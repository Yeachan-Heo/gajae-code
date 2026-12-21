### Added

- Report interactive lifecycle status (`idle`, `working`, `blocked:kind=question`, and `clear` on exit) via OSC 7501 when running directly in a Tern terminal (`TERM_PROGRAM=tern`) outside multiplexers, reusing the existing herdr-core reporter and adding `GJC_OSC7501`/`PI_OSC7501` opt-out (`0`, `false`, `off`).
