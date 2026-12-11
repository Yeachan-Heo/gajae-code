### Added

- A `/skill:<name>` token typed mid-prompt after whitespace now invokes the skill, with the rest of the prompt as its arguments, matching the autocomplete that already offers it there. Unknown names, several skills, and tokens without preceding whitespace stay ordinary text (#7314).
