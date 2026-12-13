### Fixed

- A project `.env` can no longer choose the Python interpreter that Python eval runs through `VIRTUAL_ENV` or `CONDA_PREFIX`. Values from the launching shell and user-owned `.env` files still select it, a workspace `.venv` or `venv` is still detected on disk and keeps its precedence over `CONDA_PREFIX` when `VIRTUAL_ENV` names it, and commands still see the project's values.
