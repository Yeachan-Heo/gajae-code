### Fixed
- A settings save no longer fails with "Atomic YAML target retargeted" when another save of the same file is replacing it at that moment. The file's path could be read back under the other save's temporary name, or as absent; it is now read again, a bounded number of times, until the answer names the file itself.
