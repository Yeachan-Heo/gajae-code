# Install, update channels, and platform setup

## Standard install

Prebuilt standalone binaries are the supported end-user install. Bun is not required.

```sh
# Tagged installer (recommended): pin the ref, then run locally.
curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/v0.15.3/scripts/install.sh -o gjc-install.sh
sh gjc-install.sh
gjc --version
gjc --smoke-test
```

Piping the `main` branch script executes mutable content:

```sh
curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh
```

Windows (PowerShell), tagged:

```powershell
Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/v0.15.3/scripts/install.ps1 -OutFile gjc-install.ps1
powershell -File gjc-install.ps1
```

The installer downloads the current platform's GitHub release asset, verifies HTTP success, non-empty bytes, and published SHA-256 checksums, then runs `--version` and `--smoke-test`. A failed download or verification never replaces a working existing `gjc`. Version discovery uses GitHub only (`https://api.github.com` and `https://github.com/<repo>/releases/download`); firewalled or mirrored registries are not used. Offline/source workflows use `--source` with an existing Bun.

Unix default location: `~/.local/bin/gjc` (`GJC_INSTALL_DIR` overrides).
Windows default location: `%LOCALAPPDATA%\gjc\gjc.exe`.

### PDF extraction in standalone builds

Standalone and source builds extract PDF text through the native `pdf-inspector` backend. The native addon is included with supported platform builds; no JavaScript PDF package, WebAssembly sidecar, or current-working-directory lookup is required. Conversion returns page markers and document metadata. No OCR engine is bundled, so a document with no extracted text reports the page numbers that require OCR rather than treating raw PDF bytes as text. `:raw` remains an explicit request for the original response.

Published package tarballs include the patched MIT-licensed Markit 0.5.3 converter under `vendor/markit-ai` for DOCX, PPTX, XLSX, EPUB, and RTF conversion. Its license, upstream package manifest, and deterministic provenance/hash inventory are retained. Direct `npm pack` and `bun pm pack` use the checked-in vendor tree, not borrowed or staged `node_modules` graphs. The release packer retains its canonical archive limits and deterministic-output checks.

Maintainers regenerate the converter with `bun packages/coding-agent/scripts/vendor-markit.ts --generate`. This fetches only the pinned registry artifact, verifies its SHA-512 integrity, and applies `packages/coding-agent/vendor/markit-ai.patch` in an owned temporary directory without executing upstream code. `bun packages/coding-agent/scripts/vendor-markit.ts --check` verifies local inventory and patch hashes without network access; package check and build run this verification. Normal packing does not modify installed dependencies or create ownership receipts requiring recovery.

## Korean launcher alias

`가재씨` is installed alongside `gjc` as a launcher alias on package-manager installs. Standalone binaries expose `gjc`. On Windows, use `gjc` (or run from Windows Terminal / PowerShell with UTF-8 `chcp 65001` if a Hangul alias is needed).

## Supported platforms

Prebuilt standalone release binaries are published for:

- **Linux** — x64 and arm64, **glibc only** (musl/Alpine is not supported; use `--source` with existing Bun)
- **Windows** — x64
- **macOS** — Apple Silicon (arm64) and Intel (x64)

## Nightly channel

A verified nightly prerelease is published from `main` at 04:23 UTC and can also be started manually with the **nightly-release** CI dispatch. Nightly runs execute the complete main verification graph, build every supported native addon and standalone binary, and create a matching GitHub prerelease. They do not rewrite `main` or consume the `[Unreleased]` changelog sections.

```sh
curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh -s -- --channel nightly
gjc --version
gjc --smoke-test
```

Windows: pass `-Channel nightly` to `install.ps1`.

Already on GJC? Switch channels without reinstalling: `gjc update --channel nightly` moves to the latest nightly, and `gjc update --channel stable` switches a nightly install back to the latest stable (the command detects the channel switch and installs even though stable is semver-lower than the nightly). To make a channel the default for both `gjc update` and the startup update check, set **Settings → Interaction → Update Channel** (the `startup.updateChannel` setting). In the brief window where a nightly shares the stable core version, add `--force` to move onto it.

Pin an exact release tag (binary assets required):

```sh
curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh -s -- --ref v0.15.0
```

## Development / source install

Bun is required only to build GJC from source. The installer never downloads Bun.

```sh
# Requires an existing Bun 1.3.14+ on PATH
curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh -s -- --source
```

From a checkout: `bun run install:dev`, then `bun run dev` / `bun run dev:link`. The setup command installs dependencies, rebuilds the native addon, links the source CLI, and installs bundled defaults. See the repository `AGENTS.md` for the development workflow.

From a `git worktree add` checkout, run `bun run setup:worktree` instead: it installs dependencies and builds the native addon without touching the global `gjc` link, git hooks, or user defaults of your primary checkout. `bun run dev:doctor -- --worktree` reports whether the checkout can resolve workspace packages and load the native addon. `install:dev` is for the primary checkout only.

## Windows notes

GJC's shell tool requires a bash-compatible shell on Windows. After a binary install, the PowerShell installer records Git Bash if it finds it. Options:

1. Install Git for Windows: https://git-scm.com/download/win
2. Use WSL, Cygwin, or MSYS2

Native Windows `gjc --tmux` needs a tmux-compatible executable on `PATH`. For GJC-managed session guarantees, use WSL with real tmux. See [`environment-variables.md`](./environment-variables.md#interactive---tmux-startup-and-scrollmouse-profile).

### Windows DACL and ACL requirements

When `gjc update` fails with an ACL error on Windows, the executable at `%LOCALAPPDATA%\gjc\gjc.exe` has inherited or custom access control entries (ACEs) that grant write access to principals other than:
- The current user
- `BUILTIN\Administrators`
- `NT AUTHORITY\SYSTEM`

This can occur when `%LOCALAPPDATA%` has been granted access to a sandbox boundary (e.g. Codex CLI's `CodexSandboxUsers` group) or has non-inherited custom ACEs. GJC's update mechanism cannot proceed because the binary might be modified or replaced by an untrusted principal.

To fix this:

1. **Remove the unsafe permissions** from `%LOCALAPPDATA%\gjc` (the directory, not the file). The error names only the first unsafe ACE, and `icacls /remove` cannot name a SID that does not resolve to an account (it processes 0 files and exits 1332), so use the remedy printed in the error. It removes every write grant held by anyone other than SYSTEM, Administrators and you, whether the grant is set on the directory or inherited from `AppData`, and keeps every other permission. It turns inheritance off on that directory, keeping the inherited permissions as explicit ones, and the files inside pick up the result. It refuses to run on a volume root such as `C:\`. If gjc is installed directly in a volume root, reinstall it into a dedicated directory with `GJC_INSTALL_DIR`.

2. **Remove an explicit ACE** on the file named in the error, if the error says the ACE is explicitly set. For a named principal, use `icacls`. `CodexSandboxUsers` is a local group on your machine, not a `BUILTIN` alias:
   ```powershell
   icacls "$env:LOCALAPPDATA\gjc\gjc.exe" /remove "$env:COMPUTERNAME\CodexSandboxUsers"
   ```
   For a SID (`S-1-...`), use the .NET ACL API, which works for SIDs that `icacls` cannot resolve. Replace the example with the SID from the error:
   ```powershell
   $f = "$env:LOCALAPPDATA\gjc\gjc.exe"
   $acl = [Security.AccessControl.FileSecurity]::new($f, 'Access')
   $acl.PurgeAccessRules([Security.Principal.SecurityIdentifier]'S-1-5-21-...')
   if ($PSVersionTable.PSVersion.Major -ge 6) { [IO.FileSystemAclExtensions]::SetAccessControl([IO.FileInfo]$f, $acl) } else { [IO.File]::SetAccessControl($f, $acl) }
   ```

3. **Re-run the update**:
   ```powershell
   gjc update
   ```

If you need the inherited ACL (e.g., for your sandboxed development environment), consider granting access only at the level where it is required, or use a dedicated directory outside `%LOCALAPPDATA%` for GJC (set via `%GJC_INSTALL_DIR%` before installation).

## Shell completion

GJC can generate a Fig/withfig-compatible spec for [Microsoft inshellisense](https://github.com/microsoft/inshellisense):

```sh
gjc completion inshellisense --install
```

The installer writes `gjc.js` plus a minimal `index.js` into inshellisense's default local spec directory (`~/.fig/autocomplete/build`). If that directory already has an unrelated `index.js`, GJC refuses to clobber it unless `--force` is explicit; use `--dir <path>` for a separate GJC-only spec directory.

## Launch-time updates

Interactive startup checks GitHub releases for a newer GJC version in the background by default. This check is notify-only and non-mutating: GJC never installs or replaces itself during launch.

- Standalone binary or former Bun/npm install on a supported platform → `gjc update` installs the matching GitHub release binary. Existing standalone binaries are atomically replaced. Package-manager installs migrate to a separate user binary path, even at the same version; shims are neither overwritten nor uninstalled. A target that already passes release-checksum, version, and smoke-test verification is reused without downloading the binary again (unless `--force` is set).
- Source checkout or `dev:link` executable → update, pull, build, and link through that checkout's original workflow. `gjc update` refuses to self-overwrite it.
- Project dependency install (`<project>/node_modules/.bin/gjc`, including the real `.exe` that Windows dependency installs place there) → update the dependency, not the file: `gjc update` refuses with package-manager instructions because that file belongs to the project's lockfile, and replacing it fails on Windows ACLs (#6842).
- Unsupported platform or unknown target → rerun the documented platform installer.

Run `gjc config set startup.checkUpdate false` to disable the launch-time check. Network failures are ignored so they do not block startup.

`gjc update` resolves `stable` from GitHub `/releases/latest` and `nightly` from the newest published GitHub prerelease. Optional `GITHUB_TOKEN` / `GH_TOKEN` raises API rate limits. `--check`, `--force`, and channel switch-back semantics are unchanged.

By default, `gjc update` keeps its normal output concise: internal daemon stop and notification-recovery cleanup detail stays quiet unless a running daemon was actually stopped or restarted (one short line naming it), or a cleanup step failed. Add `--verbose` to print the full daemon and recovery detail. A verified runtime that predates `update-recovery` uses the legacy compatibility handoff and keeps that older runtime's existing output regardless of verbose mode.

### After a package-manager migration

“Installed and verified” confirms the standalone binary, not which executable your current shell will run. A same-version migration changes the installation type, not the version. Use the explicit verified binary path printed by the updater to launch it directly; for the default POSIX location:

```sh
"$HOME/.local/bin/gjc" --version
"$HOME/.local/bin/gjc"
```

Check command resolution in the same shell where you ran the update:

```sh
type -a gjc
command -v gjc
hash -r                  # Bash: clear cached command locations
# rehash                 # zsh equivalent
command -v gjc
gjc --version
```

A stale Bash command hash can retain the Bun shim even when `type -a gjc` lists the standalone binary first. Clearing that hash can activate the standalone binary without any PATH edit. Only if resolution still selects another install should you check aliases/functions and ensure the standalone directory precedes the shim directory on PATH. On PowerShell, inspect `Get-Command gjc -All` and `where.exe gjc`, and invoke the printed binary path with `& 'path/to/gjc.exe'`. No shim removal is required.

## Retry configuration

Provider retry budgets live in `~/.gjc/agent/config.yml`:

```yaml
retry:
  requestMaxRetries: 4
  streamMaxRetries: 100
  maxRetries: 3
  maxDelayMs: 300000
```

`requestMaxRetries` applies before a stream is established. `streamMaxRetries` applies only to replay-safe transient stream failures. Invalid auth, unsupported models/providers, malformed requests, context overflow, user aborts, and permanent quota failures remain fail-fast.
