# Contributing to Gajae-Code
Maintainers and their access are listed in [MAINTAINERS.md](./MAINTAINERS.md).

Thanks for contributing. This guide is intentionally short so pull requests land on the right branch with enough context to review.

## Branch policy

Open pull requests against `dev`.

Do not target `main` unless a maintainer explicitly asks you to. `main` is reserved for maintainer-directed release flow, so PRs opened against `main` may be closed and asked to reopen against `dev`.

## Local setup

This repository uses Bun workspaces.

```sh
bun install
bun run dev:doctor
```

To run Gajae-Code from the checkout:

```sh
bun run dev
```

## Focused tests

Run the smallest command that covers your change before opening a PR. Common options are:

```sh
bun test path/to/file.test.ts
bun run check:tools
bun run check
```

Use focused tests first for code changes, then broader checks when the change affects shared behavior or release-critical paths.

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

Merges to `dev` require one approving GitHub review from a write-access maintainer on the exact current head. This is enforced by the repository's native GitHub ruleset.

**Release backmerge note.** `bun run release` automates the propagation of the just-published release commit from `main` into `dev` to keep them in sync. The backmerge runs after the release is tagged and published to main, and creates a pull request to bring the new release commit into dev. This PR must be reviewed and approved by a maintainer before it can be merged, following the same exact-head approval requirement as all other dev merges. The release publication is not blocked by the backmerge PR — if the PR encounters issues during creation, the release is already published and the step reports it, leaving manual synchronization for later correction.

Metadata-only PR edits must not manufacture successful required checks by skipping the aggregate jobs. Dev CI validates those events through real code-validation jobs; separate metadata concurrency preserves an already-running code-validation run. Pending, failed, cancelled, or missing dependency evidence cannot satisfy the aggregate. State-gate relevance is decided before native provisioning, with runtime prompt Markdown in dependency workspaces treated as executable input rather than documentation.

## Re-requesting reviews

To request another review after addressing feedback, put `/re-review` alone on the first line of a comment. Notes for reviewers may follow on later lines. Only the PR author or someone with `admin`, `maintain`, or `write` permission can trigger the workflow.

The workflow considers each human reviewer's latest review. It re-requests `CHANGES_REQUESTED` and `COMMENTED` reviews, plus `DISMISSED` approvals only when the matching timeline event identifies the push that dismissed the approval. It skips manual or unverified dismissals, the PR author, reviewers without repository read access, and anyone already requested.

**Note:** `issue_comment` workflows only activate once the triggering file (`.github/workflows/re-review.yml`) is present on the repository's default branch, `main`. Merging this PR to `dev` alone does not activate `/re-review`; the workflow will not trigger on comments until the file reaches `main`.
