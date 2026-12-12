### Fixed

- On Windows, a variable the launching shell exported in lower or mixed case, such as `virtual_env`, is now recognized as the operator's value. GJC previously treated it as missing when the project `.env` declared another value for the same name, and ignored it.
