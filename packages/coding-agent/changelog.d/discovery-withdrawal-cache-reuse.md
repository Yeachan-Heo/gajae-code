### Fixed

- Discovered models that a provider models-list response explicitly withheld for an advertised capability stay withdrawn when the discovery cache is reused or replaced from an offline snapshot. Previously the cached row dropped the withdrawal evidence, so filtered models returned to the catalog after a cache hit.
