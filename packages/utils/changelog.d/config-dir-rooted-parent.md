### Fixed

- `GJC_CONFIG_DIR` and `PI_CONFIG_DIR` values with a leading separator followed by escaping `..` segments, such as `/../name`, no longer move the config directory outside the home directory. They are ignored like other escaping values.
