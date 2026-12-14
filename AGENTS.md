# Gajae-Code Agent Contract

Gajae-Code (`gjc`) is a Bun-workspace TypeScript monorepo with Rust natives. This file is the repo-local operating contract: architecture map, dev utilities, and the rules that are not derivable from `docs/`. For deep dives, start at `docs/` (per-topic) and `docs/tools/` (per-tool runtime docs).

## Architecture

Runtime is Bun (`bun@<pinned in package.json>`); everything runs from source via `bun`, and release binaries are compiled with `packages/coding-agent/scripts/build-binary.ts`.

Dependency direction (roughly bottom-up):

```
utils ─┬─▶ ai ─────┬─▶ agent ─▶ coding-agent (gjc CLI, primary product surface)
       ├─▶ tui ────┘               │
       └─▶ natives (napi-rs ◀── crates/pi-natives)
                                   └─▶ stats (dashboard), sdk surfaces
```

| Workspace | Role |
| --- | --- |
| `packages/coding-agent` | Main `gjc` CLI. Entry: `src/cli.ts`. Subsystems live in `src/` (tools, tui, session, sdk, workflow, hooks, lsp, daemon, …). Unless stated otherwise, work targets this package. |
| `packages/agent` | Agent runtime: tool calling, state, orchestration. |
| `packages/ai` | Multi-provider LLM client with streaming. `src/models.json` is generated — never edit; regenerate via `bun run generate-models`. |
| `packages/tui` | Terminal UI library with differential rendering. |
| `packages/natives` + `packages/natives-<platform>` | napi-rs bindings over `crates/pi-natives` (text/image/grep/shell/pty). See `docs/natives-*.md`. |
| `packages/stats` | Local observability dashboard (`gjc stats`). |
| `packages/utils` | Shared utilities (`@gajae-code/pi-utils`): logger, `isCompiledBinary`, path/string helpers. |
| `packages/*-benchmark` | Edit / orchestration-token benchmarks; not shipped. |
| `crates/` | Rust: `pi-natives`, `pi-shell`/`brush-*` (vendored shell), `pi-ast`, `pi-iso`, `git-daemon`, `gjc-sdk`. Driven via `bun scripts/run-rs-task.ts`. |

When the user says "agent" or asks why the agent behaves a certain way, they mean the coding-agent CLI implementation, not the assistant editing the repo.

## Dev utilities

Run the CLI from source — no build step needed:

```sh
bun run dev                 # run gjc from source (packages/coding-agent/src/cli.ts)
bun run dev -- <args>       # e.g. bun run dev -- stats --help
bun run stats               # gjc stats from source
```

One-time / environment setup:

```sh
bun run install:dev         # PRIMARY CHECKOUT ONLY: bun install + native build + workspace links + dev:link + setup defaults
bun run setup:worktree      # git worktree only: bun install + native build, no global-state changes
bun run dev:link            # symlink `gjc` on PATH to the source CLI (scripts/dev-link.ts)
bun run dev:doctor          # verify PATH resolution of `gjc` points at this workspace
bun run dev:doctor -- --worktree   # verify this checkout can resolve workspace deps and load the native addon
bun run install:defaults    # (re)install bundled default definitions
```

A second checkout created with `git worktree add` starts with no `node_modules/` and no
built native addon, so every `bun test` fails with a bare module-resolution error until
dependencies are installed. Run `bun run setup:worktree` there (equivalent to
`bun install && bun run build:native`). Do **not** run `bun run install:dev` in a
worktree: it repoints the global `gjc` on `PATH` and overwrites user-level defaults
for your primary checkout. `bun run dev:doctor -- --worktree` reports whether the
current checkout can resolve workspace packages and load the native addon, and names
the fix when it cannot. If an older `install:dev` set `core.hooksPath` to the now-removed
`.githooks` directory, run `git config --local --unset core.hooksPath` in the primary
checkout to restore Git's default hook lookup; do not unset a custom hooks path.

Removing build output (never touches sources, `node_modules/`, `.gjc/` state, or `artifacts/` test working space):

```sh
bun run clean                # dist/, binaries/, coverage/, stray *.bun-build, *.tsbuildinfo
bun run clean:native         # also drop compiled .node addons (rebuild via build:native)
bun scripts/clean.ts --dry-run  # list targets without deleting
```

`clean` removes `packages/coding-agent/dist/`, so a `--binary`-linked `gjc` (see `dev:doctor`) stops resolving until you run `bun run --cwd=packages/coding-agent build` again. Source-linked setups are unaffected.

`artifacts/` policy (issue #4420): The root `artifacts/` directory is untracked test working space. Red-team and QA tests write evidence there and read it back within the same run (`g011`/`g014`/`g015`/`vb001-gen5`). The directory is gitignored at root and is not committed. Deterministic test fixtures that must be tracked belong in `packages/*/test/fixtures/`. The `clean` command deliberately does not touch `artifacts/`.

The generated `g003`, `g011`, `g014`, and `g015` QA-report JSON files are also ignored under `packages/tui/artifacts/` because package-local test runs write there. This exception does not apply to the intentionally tracked `issue-3798` validation/capture evidence pair. `scripts/artifacts-tracked-policy.test.ts` checks both output locations from the repository root, independent of the test runner's working directory.

Verification (never run `tsc`/`npx tsc` directly at repo root; use these):

```sh
bun run check               # full TS + Rust checks (types, schemas, gates, workspaces)
bun run check:ts            # TS-only aggregate
bun --cwd=packages/<pkg> run check   # targeted package typecheck
bun test packages/<pkg>/test/<file>.test.ts   # targeted tests — prefer this first
bun run test                # full TS + Rust test suites (slow)
bun run lint / fmt / fix    # biome + workspace variants; :rs suffix for Rust
```

Generated artifacts — change the generator, then regenerate; `check` enforces sync:

```sh
bun run generate-schemas    # schemas/*.schema.json    (check:schemas)
bun run generate-models     # packages/ai/src/models.json
bun run generate-plugins    # plugins/                 (check:plugins)
bun run generate-docs-index # coding-agent docs index
```

Other useful entry points:

```sh
bun run ci:test:smoke                 # --version/--help/--smoke-test fast sanity
bun run restart:sdk-broker            # restart the local SDK broker
bun run conformance:run               # ACP conformance
bun run bench:edit / bench:orchestration-tokens
bun run stats:sync / stats:tools / stats:edits   # session-stats analysis (python3)
```

Required rebrand/default-surface gates after workflow-definition changes:

- `bun scripts/check-visible-definitions.ts`
- `bun scripts/verify-g002-gates.ts`
- `bun scripts/rebrand-inventory.ts --strict`
- `bun test packages/coding-agent/test/default-gjc-definitions.test.ts`

## Public workflow surface

GJC exposes exactly four default workflow skills (`deep-interview`, `ralplan`, `ultragoal`, `autoresearch`; bundled at `packages/coding-agent/src/defaults/gjc/skills/`) and exactly four role agents (`executor`, `architect`, `planner`, `critic`; bundled at `packages/coding-agent/src/prompts/agents/`). Do not add, document, install, or route to additional defaults without an explicit product decision and gate update.

- Do not commit repo-visible `.gjc` default definitions; runtime `.gjc` discovery covers local overrides.
- Runtime state, plans, specs, and ledgers belong under `.gjc/`.
- Public commands, paths, and examples must use `gjc` and `.gjc`; preserve upstream attribution in source comments where appropriate.
- Keep source-bundled skills/agents in sync with tests/gates; do not rely on committed `.gjc` copies.
- Planning workflows (`deep-interview`, `ralplan`) never execute implementation without explicit user approval; artifacts stay `pending approval` until then. `autoresearch` is a research workflow: it produces findings and a verdict, never an implementation.
- Subagent await timeouts are observation windows, not failure signals; inspect before cancelling.
- GitHub comment `/re-review` re-requests eligible reviewers whose latest review is `CHANGES_REQUESTED`, `COMMENTED`, or an approval GitHub automatically dismissed after a push. It skips pending requests and manual or unverified dismissals. `/re-review` must be the entire first line of the comment; put any notes on later lines.

## Code quality

- No `any` unless absolutely necessary.
- Never use `ReturnType<>`; write the actual type name.
- No inline imports: no `await import()`, no `import("pkg").Type`. Top-level imports only.
- Check `node_modules` for external API types instead of guessing.
- Prefer `export * from "./module"` in barrel files; remove redundant paths on ambiguity.
- Use ES `#private` fields; no `private`/`protected`/`public` modifiers except constructor parameter properties.
- Use `Promise.withResolvers()` instead of `new Promise((resolve, reject) => ...)`.
- Prompts live in static `.md` files imported with `with { type: "text" }`; never build prompts inline.

## Bun and filesystem conventions

| Operation | Use | Avoid |
| --- | --- | --- |
| File read/write | `Bun.file()`, `Bun.write()` | `readFileSync`, `writeFileSync` |
| Spawn simple commands | Bun Shell (`$\`cmd\``) | `child_process` |
| Sleep | `Bun.sleep(ms)` | timeout promises |
| JSON5/JSONL | `Bun.JSON5`, `Bun.JSONL` | ad-hoc parsers |
| String width/wrap | `Bun.stringWidth`, `Bun.wrapAnsi` | custom ANSI wrapping |

Use namespace imports for Node modules (`import * as fs from "node:fs/promises"`, same for `path`, `os`). Use `node:fs/promises` for directory ops; skip redundant parent-dir creation before `Bun.write()`.

## Worker scripts

Spawn workers with the compile-safe hybrid pattern:

```ts
import { isCompiledBinary } from "@gajae-code/pi-utils";

const worker = isCompiledBinary()
	? new Worker("./packages/<pkg>/src/<worker>.ts", { type: "module" })
	: new Worker(new URL("./<worker>.ts", import.meta.url).href, { type: "module" });
```

Every worker entry must also be listed as an extra compile entrypoint in `packages/coding-agent/scripts/build-binary.ts`. Validate new worker paths with the relevant smoke test; `gjc --smoke-test` covers the stats sync worker.

## Logging and TUI safety

No `console.log`/`console.warn`/`console.error` in `packages/coding-agent/` — it corrupts TUI rendering. Use the centralized logger from `@gajae-code/pi-utils`.

All text in tool renderers must be sanitized: `replaceTabs()`, `truncateToWidth()`/`ui.truncate()` with shared limits, `shortenPath()` for home paths, shared preview constants for previews. Apply to success, error, diff, and streaming render paths alike.

For UI/dashboard/TUI visual work, follow `docs/ui-design-visual-qa.md` before broad product-screen implementation.

## Testing rules

Test externally observable contracts: behavior, output shape, state transitions, error mapping, regression-prone parsing boundaries.

Avoid placeholder tests, tautologies, broad `not.toThrow()` assertions, duplicated coverage, long-lived global mutations, and `mock.module()`. Prefer `vi.spyOn(...)` with cleanup. Compile-time guarantees belong in type checks, not runtime tests.

- Under `bun test`, `process.env.HOME` (what children see) may differ from `os.homedir()` (what in-process code uses). Build in-process expectations from `os.homedir()`, and pass `env.HOME` explicitly to give a child a specific home.

## Commit, changelog, release

- Always commit incrementally; atomic commits are preferred. One logical change per commit — never batch unrelated work.
- For targeted branch / PR-like work, always open a PR targeting `dev`.
- Agent reviews (`architect`/`critic`) are advisory comments on the PR. Merges to `dev` require one approving GitHub review from a write-access maintainer on the exact current head (enforced by native ruleset).
- Commit messages use the lore format: conventional-commit subject, a short why-focused body, then structured trailers. Include only the trailers that apply.

  ```
  feat(auth): switch session store from JWT to server-side sessions

  Client-side JWTs leaked user roles into browser storage.
  Server-side sessions let us revoke access instantly on permission changes.

  Lore-id: a1b2c3d4
  Constraint: must support horizontal scaling -- use Redis-backed store
  Constraint: session TTL must not exceed 24h per compliance policy
  Rejected: JWT with short expiry | still leaks roles to client
  Rejected: encrypted JWT | adds decryption overhead on every request
  Confidence: high
  Scope-risk: wide
  Reversibility: migration-needed
  Directive: do not cache session objects at the application layer
  Tested: concurrent session creation under load
  Not-tested: Redis failover behavior
  Supersedes: f7e8d9c0
  ```

- Release notes are per-change fragments: add `packages/<pkg>/changelog.d/<slug>.md` with `### <Section>` blocks whose entries are `- ` bullets. Never edit `## [Unreleased]` in `packages/*/CHANGELOG.md` directly — a single shared insertion point made every PR conflict on the same lines and forced a rebase that invalidated its exact-head approval (issue #5491); distinct fragment file names cannot conflict. `scripts/release.ts` folds pending fragments into the package changelog and consumes them at release time. Released sections stay append-only.
- Release flow: `bun run release` (scripts/release.ts) after changelogs and verification are complete.
