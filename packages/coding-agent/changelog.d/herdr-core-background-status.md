### Fixed

- Herdr desktop app and Tern terminals now keep showing GJC as `working` after a turn ends while background jobs still run, instead of reporting `idle`/`done` and firing the finish alert early. The Herdr TUI already did this (#8172).
