### Performance

- Deduplicate redundant managed assistant shell clones, event snapshots, and duplicate JSON/clone-surface byte walks across streaming delta frames in `packages/agent/src/agent-loop.ts` using per-transaction string byte caching and WeakMap-tracked detached shells, while preserving event-time isolation, transient Unicode escape evidence stripping, and untrusted-DAG getter accounting.
