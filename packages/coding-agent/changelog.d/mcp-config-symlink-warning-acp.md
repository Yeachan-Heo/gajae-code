### Fixed

- `gjc acp --mcp-config <path>` no longer prints the symbolic-link warning before rejecting the option. ACP does not support `--mcp-config`, so the advice to resolve the link could not help there (#8140).
