### Fixed

- A finished `gjc -p` run no longer exits 1 because session teardown hit its 5 s signal deadline while coordinator persistence was still flushing on a slow disk. It prints a warning naming the pending step and keeps waiting up to 60 s more. It fails only if persistence is still pending after that (#8209).
