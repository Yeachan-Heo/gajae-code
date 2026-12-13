### Fixed

- `gjc setup python`, `gjc setup stt`, speech-to-text, the web fetch fallback's dependency check, and the diff summary in remote session updates now start `python` and `git` with the filtered environment GJC's other helpers use. A project `.env` could otherwise use `PYTHONHOME` or, on macOS, `DEVELOPER_DIR` to choose the code those commands run.
