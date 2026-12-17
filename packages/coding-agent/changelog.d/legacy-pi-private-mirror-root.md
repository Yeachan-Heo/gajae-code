### Fixed

- Legacy pi extensions are now mirrored into a fresh owner-private temporary directory that is removed once the module loads, instead of the fixed, world-readable `<tmp>/gjc-legacy-pi-file`, which another local user could pre-create or link to make gjc run their code
