# Contributing to Gajae-Code
Maintainers and their access are listed in [MAINTAINERS.md](./MAINTAINERS.md).

Thanks for contributing. This guide is intentionally short so pull requests land on the right branch with enough context to review.

## Branch policy

Open pull requests against `dev`.

Do not target `main` unless a maintainer explicitly asks you to. `main` is reserved for maintainer-directed release flow, so PRs opened against `main` may be closed and asked to reopen against `dev`.

## Local setup

This repository uses Bun workspaces and Rust natives. Follow [AGENTS.md](./AGENTS.md) for the workspace map, dependency direction, and coding conventions.

```sh
bun run install:dev          # primary checkout only
bun run dev:doctor
```

For a Git worktree, use `bun run setup:worktree` and `bun run dev:doctor -- --worktree` instead. Do not run `install:dev` there: it repoints the global `gjc` and overwrites user-level defaults.

To run Gajae-Code from the checkout:

```sh
bun run dev
```

Keep runtime state and plans under `.gjc/`, untracked test evidence under `artifacts/`, and tracked deterministic fixtures under `packages/*/test/fixtures/`. Change generators rather than generated files. Use the repository's Bun APIs, shared logger and rendering helpers, and compile-safe worker pattern from AGENTS.md; do not introduce parallel conventions.

## Preparing a contribution draft

Use `/contribute-pr [focus instructions]` in GJC to prepare a draft, not to submit a contribution. It writes local redacted context artifacts, a manifest, and a worker prompt under `.gjc/contribution-prep/`; it does not automatically launch a worker. Review the artifacts for sensitive information, then run the worker prompt in a fresh session in a separate terminal. Read the manifest and its relative artifact pointers rather than assuming the transcript is embedded in the prompt.

The output should cover a title, problem, reproduction/context, proposed fix or plan, affected files, tests, and remaining risks. This is draft-only preparation: no automatic issue creation, PR opening, pushes, or other remote writes. Those actions require explicit confirmation in the fresh session. Redaction and bounded captures can omit relevant evidence; they are not proof that the dump is complete or safe to publish.

## Implementation review

- Trace the changed contract through every caller and public surface, including CLI, TUI, SDK, persisted data, configuration, bundled defaults, and upgrade behavior where applicable. Keep caller behavior consistent; update source defaults and their consumers, not local `.gjc` copies.
- Keep documentation, help, examples, and runtime guidance true to the implemented behavior. Distinguish shipped behavior from proposals and record intentionally unchanged surfaces with a reason.
- Check that failures propagate with actionable errors rather than false success. Exercise cancellation, timeouts, concurrent operations, stale ownership, and cleanup after partial failure where relevant; verify that resources and state are not leaked or removed while another caller still owns them.
- For changes that process growing inputs or history, compare work and retained memory against the base branch as input size or repetition increases. Look for repeated scans or copies of earlier data.

## Focused tests

Run the smallest command that covers your change before opening a PR. Common options are:

```sh
bun test path/to/file.test.ts
bun run check:tools
bun run check
```

Use focused tests first for code changes, then broader checks when the change affects shared behavior or release-critical paths.

For regressions, add an isolated behavior test and demonstrate red before the fix and green after it. Assert observable output, state transitions, error mapping, and boundary cases, not implementation trivia or broad `not.toThrow()` claims. Avoid `mock.module()` and long-lived global mutations; restore spies, environment changes, and temporary resources. Follow AGENTS.md for Bun home-directory semantics and repository check commands; do not invoke root `tsc` directly.

## Independent AI QA

Use a fresh-context AI reviewer, independent of the implementer, to compare the **original request and acceptance criteria against the complete diff** and relevant source/tests. Do not supply the implementer's narrative, conclusions, or self-review as the review's basis. Include all changed files and untracked additions; a bounded `/contribute-pr` dump alone is not a complete diff.

Ask the reviewer to identify missing requirements, regressions, caller/default/upgrade mismatches, misleading docs, failure propagation, races, and cleanup gaps. Report findings with file/line references and concrete evidence, separating observed failures from hypotheses. Record commands and results, untested paths, unavailable evidence, and remaining risks; never turn an unrun check into a pass. After fixes, rerun affected tests and repeat fresh-context QA against the updated complete diff and original request.

AI QA is advisory only: it does not approve or merge a PR, replace required checks, or satisfy the exact-head maintainer approval below.

## Changelog fragments

Record a user-facing change as **one fragment file per change**:

```sh
packages/<pkg>/changelog.d/<slug>.md   # e.g. packages/coding-agent/changelog.d/5491-fragment-notes.md
```

The file holds one or more `### <Section>` blocks (`### Added`, `### Changed`, `### Fixed`, …) whose entries are `- ` bullets:

```markdown
### Fixed

- The thing that was broken now works (#1234).
```

This pattern exists because of what it replaces. Contributors used to append their entry under `## [Unreleased]` in `packages/<pkg>/CHANGELOG.md`, which put every pull request on the same lines of the same file. Git cannot auto-merge two insertions at the same position, so each merge dirtied every other open PR. Distinct fragment file names cannot conflict, so the shared insertion point stops existing.

`scripts/release.ts` folds every pending fragment into its package's `## [Unreleased]` section and deletes the consumed files as part of the release commit. Run `bun scripts/changelog-fragments.ts check` to validate fragments locally, and Dev CI rejects a pull request that edits a guarded `## [Unreleased]` section directly or deletes a fragment.

## Rebasing onto `dev`

`dev` moves often, so expect to rebase. One generated file, and one file that should no longer conflict, behave in ways worth knowing about up front.

**`packages/*/CHANGELOG.md` should not conflict at all.** Release notes are fragments (see [Changelog fragments](#changelog-fragments)), so no pull request edits that file and there is nothing left to conflict. A branch that predates the fragment contract can still conflict there: keep **both** `## [Unreleased]` entries, then move your own note into `packages/<pkg>/changelog.d/<slug>.md` in the same commit and restore the shared section with `git checkout origin/dev -- packages/<pkg>/CHANGELOG.md`. Never move an entry into a released `## [X.Y.Z]` section, and never edit a released section — that version already shipped and its notes are historical record.

Resolving one of these by emptying the file is a real hazard, not a hypothetical: ten pull requests across six authors did exactly that within ten minutes of the merge driver being removed, each leaving a one-byte changelog with every released section gone. CI now fails a PR that removes any `## [X.Y.Z]` heading (`scripts/changelog-history-guard.ts`), but check before you push:

```sh
git cat-file -s HEAD:packages/coding-agent/CHANGELOG.md   # expect ~300 KB, not 1
```

If it is already lost, recover with `git checkout origin/dev -- packages/<pkg>/CHANGELOG.md` and re-add only your own note as a fragment.

**`packages/coding-agent/src/internal-urls/docs-index.generated.ts` is generated and untracked.** `bun install` rebuilds it through the root `prepare` hook, and `bun run generate-docs-index` rebuilds it on demand. Do not commit it. If you see it in `git status`, something forced it back into the index — `git rm --cached` it. A tracked copy inlines every doc onto a single line, which git cannot three-way merge, so it conflicts on every rebase.

## Nightly release operations

The `CI` workflow publishes a scheduled nightly prerelease from `main` at 04:23 UTC. Maintainers can run the same cycle with **Run workflow → nightly-release**, but manual dispatches must select the `dev` branch: the workflow's `release_metadata` gate rejects manual nightlies from `main` or any other ref. The run must pass the complete dev check/test graph before publication, then publishes all public packages under the npm `nightly` dist-tag and creates a matching immutable GitHub prerelease with binaries and package-evidence assets. Do not create or move nightly tags manually, and do not edit package versions or `[Unreleased]` changelog sections for a nightly run; version staging is ephemeral inside CI.

## PR checklist

- Target branch is `dev`, not `main`.
- The PR description explains what changed and why.
- Relevant focused tests or checks are listed in the PR description.
- User-facing changes include a changelog fragment under `packages/<pkg>/changelog.d/` when appropriate.

## Approval requirement

Merges to `dev` require one approving GitHub review from a write-access maintainer on the exact current head and a passing `Dev integration gate`. Stacked PRs receive this check once retargeted to `dev`; before that, their `Advisory stack snapshot` is evidence only.

- `Dev PR preflight` is an optional early signal for direct `dev` PRs. It checks the head-bound plan, independent CI meta-tests, and any planned fast shards. It does not wait for native builds, platform checks, or virtual integration. It is not permission to merge.
- `Dev integration gate` requires the affected suite on the PR head, state gates, and virtual integration. The head must contain the base from the PR event. Virtual integration separately fetches a snapshot of `dev`, checks the merge for conflicts even without canaries, and runs risk-selected tests on the merged tree. The summary records both revisions and the tree. A passing check does not reserve a merge position or cover subsequent changes to `dev`. Before merging, verify that `dev` still matches the snapshot or validate the new combination. Do not assume a branch rule enforces freshness.
- Dev pushes run broader affected checks. Pending pushes may be replaced. The next run compares its head against both the last reachable successful dev push through the previous tip and the previous tip itself for affected and state selection. The daemon generation guard also checks both baselines when they differ. If no such baseline is available among the last 100 successful dev pushes, validation fails rather than silently narrowing the range.
- A manual `head_sha` dispatch uses the workflow revision's validator on the requested head with its reachable green baseline, not a live PR snapshot. It cannot issue the PR gate.

**Ruleset bypass.** People whose role carries ruleset bypass permission, such as the repository owner and maintainers, may bypass these requirements when they explicitly choose to, for example to land an urgent fix or a release backmerge. Bypass is an explicit, per-merge decision by that person, never the default path. Automation and agents acting on a maintainer's account must not bypass unless that maintainer explicitly asks for it on the PR in question.

**Release backmerge note.** `bun run release` automates the propagation of the just-published release commit from `main` into `dev` to keep them in sync. The backmerge runs after the release is tagged and published to main, and creates a pull request to bring the new release commit into dev. This PR must be reviewed and approved by a maintainer before it can be merged, following the same exact-head approval requirement as all other dev merges. The release publication is not blocked by the backmerge PR — if the PR encounters issues during creation, the release is already published and the step reports it, leaving manual synchronization for later correction.

Title or body edits without a base change skip code validation under separate check names and do not cancel an active code-validation run. Retargeting still runs validation, even when the title or body changes at the same time. Pending, failed, cancelled, or missing dependency evidence cannot satisfy the aggregate. State-gate relevance is decided before native provisioning, with runtime prompt Markdown in dependency workspaces treated as executable input rather than documentation.

## Re-requesting reviews

To request another review after addressing feedback, put `/re-review` alone on the first line of a comment. Notes for reviewers may follow on later lines. Only the PR author or someone with `admin`, `maintain`, or `write` permission can trigger the workflow.

The workflow considers each human reviewer's latest review. It re-requests `CHANGES_REQUESTED` and `COMMENTED` reviews, plus `DISMISSED` approvals only when the matching timeline event identifies the push that dismissed the approval. It skips manual or unverified dismissals, the PR author, reviewers without repository read access, and anyone already requested.

**Note:** `issue_comment` workflows only activate once the triggering file (`.github/workflows/re-review.yml`) is present on the repository's default branch, `main`. Merging this PR to `dev` alone does not activate `/re-review`; the workflow will not trigger on comments until the file reaches `main`.
