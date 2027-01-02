# Changelog

## [Unreleased]

## [0.24.5] - 2027-01-02

## [0.24.4] - 2027-01-01

### Fixed

- `GJC_CONFIG_DIR` and `PI_CONFIG_DIR` values with a leading separator followed by escaping `..` segments, such as `/../name`, no longer move the config directory outside the home directory. They are ignored like other escaping values.

## [0.24.3] - 2026-12-30

## [0.24.2] - 2026-12-30

### Changed

- Defer eager compilation of crash-redaction regular expressions and macOS `dlopen` lookups until first use, and deduplicate `.env` reads between directory and environment helpers to reduce CLI startup latency and memory footprint.

- Deferred crash-redaction regular expression compilation until first use to reduce CLI startup latency.

- Detection reads a branded `OriginalText` and returns ranges; `applyRedactions` is the only function that produces `RedactedText`. A `RedactedText` is not assignable to `OriginalText`, so feeding masked output back into a detector is a type error rather than a silent reclassification.
- `findCredentialContainerSpans` reports the credential-container ranges of the text it is given without mutating it, so a caller that also detects private-key blocks can apply both to its original text in one pass.
- `findUnpairedPrivateKeyBanner` is replaced by `findUnpairedPrivateKeySpans`, which reports each opener that no footer closes together with the body it owns. Callers apply that range in the same classification pass instead of rescanning masked output and deleting text after the banner.
- `CrashFingerprintOptions.alreadyMasked` lets a caller that persisted already-masked text compute the current identity without running detection over its own output again.
- The v3 message normalization folds a preserved auth cue into its continuation marker, so base-produced multiline `Basic` records keep the same fingerprint as current records.
- `findUrlCredentialSpans` reports only the userinfo range of a URL, so a caller can keep the scheme and host printed while masking the credential.
- `findYamlBlockScalarSpans` reports the printed body ranges of credential-named block scalars and stops a body discovered inside a credential container at that container's close, so unrelated text after the container survives. A header-shaped line inside a quoted container value under any key is data, not a block scalar, and does not start a body scan.
- `redactStructuredSecrets` only reads a flat name/value array or a `{ name, value }` record as header pairs when the caller opts in, by boolean or by a field-name predicate such as the new `isHeaderCollectionKey`, so ordinary data keeps its values.
- `redactStructuredSecrets` takes a `resolveKey` hook so a caller that decodes names before serializing classifies the credential test, the header-collection test and the header-record member roles by the decoded name. Callers that pass no hook keep the name as given.

- Defer `process.stdout.fd` and `fstatSync` resolution inside `createProcessStdoutEpipeClassifier` until first fallback attribution so CLI fast paths avoid eager `node:stream` / `WriteStream` initialization.

### Fixed

- Crash redaction keeps diagnostics that follow a bracketed credential value containing an apostrophe (`O'Brien`, `users'`, `'tis`, `D'Angelo`), without extending a closed credential container over following text or masking a YAML block-scalar header. New crash records use fingerprint version 6; existing records remain verifiable with their original fingerprint versions.

- Crash-log redaction keeps quoted credential assignments line-bounded when an unrelated colon appears elsewhere in the same log, preserving continuation diagnostics instead of redacting them.

- A base64/token68 auth continuation is masked again. The diagnostic-line guard read the trailing `=` padding as an assignment, so `Basic\nZml4dHVyZTpwYXNzd29yZA==` stayed unchanged; padding is now distinguished from `key=value`. A padded token followed by a diagnostic is split at the token boundary, so `Basic\nZml4dHVyZTpwYXNzd29yZA== diagnostic=keep` masks the token and keeps the diagnostic, while a genuine diagnostic line after a cue (`Basic\ndiagnostic= keep`) is still preserved: padding only counts when it completes a base64 group, and an all-lower-case payload counts only when two pads or a field after it show that the `=` is padding. In the serialized shape the guards read the whole escaped value line instead of the space-delimited slice, so `{"code":{"detail":"Basic\\ndiagnostic= keep"}}` keeps its assignment just like the raw text while the replacement range still covers only the token.
- A wrapped URI after an auth cue keeps its text. `Token\n_https://app:synthetic@db.example.com/db_` used to lose the whole URI to the continuation rule; the guard now accepts any run of wrapper characters, so `Token\n**https://app:synthetic@db.example.com/db**` masks only the userinfo and keeps the wrapper, scheme, host, path and Markdown delimiters.
- An apostrophe in a plain YAML scalar no longer ends a bracketed container early. A quote opens a container value only after `[`, `{`, `,`, `:` or `=`, so `wrapper: [don't, "…"]` keeps its quoted multiline data out of the block-scalar scan and the surrounding document survives.
- A comment shaped like a container assignment no longer opens a container. `# wrapper: ["ignored\nsecret: |\n  …` used to hide the real block scalar below it; the line is ignored when the quoted-data bound is decided, so the body is masked and the surrounding text stays verbatim. An inline comment (`wrapper: visible # wrapper: […]`) ends structural recognition the same way, so it cannot open a phantom quoted container over the real header below it.
- An escaped continuation ends at the next serialized line break. `bearer\nopaquecredential123\ndiagnostic=keep` in a serialized field used to swallow everything after its token; the scan now stops at the next `\n` escape, so only the credential is replaced and the escaped segment structure survives.
- An unpaired private-key banner is detected on the original text and replaced only through the body it owns. A banner with no footer used to erase the rest of a preview, deleting a nested sibling (`note`) or prose after it and leaving invalid JSON; the replacement now stops at the end of the base64 body. The banner's trailing spaces before its break belong to the banner, so a padded banner still masks the base64 line under it, and the body ends before a following diagnostic key (`Note: keep`) or prose, so siblings, prose and syntax survive while the credential body is still masked. A comma inside a still-open serialized string is content, not the end of the value, so `Note, keep` after the body is preserved as well.
- A quoted YAML mapping key is accepted as a container bound, so `"wrapper": ["ordinary\n  secret: |\n    continuation"]` keeps its comment and closing quote instead of being overwritten by a fake header.
- A lower-case `Authorization` scheme is recognized by the full-line fallback, so a trailing diagnostic (`Authorization: bearer … diagnostic=keep`) is no longer deleted with the credential.
- A crash log field is classified in full before its preview is cut. Truncating first dropped the `@` that ends a URL's userinfo and the footer that pairs a private-key block, so a credential lying beyond the 4 KiB preview bound survived; the completed field text is now masked once and then bounded, and a banner with no footer in the whole field masks the banner and the key-shaped body lines it owns while the text after them is preserved.
- A captured string field is classified after its escape decoding, so an auth continuation written as `\n` in the payload is masked like a physical line break. A serialized value keeps the escape, so the same cue-and-token shape is also recognized after an escaped break.
- Current crash output classifies once and applies once. `recordFatalCrash` classifies each captured field in full before bounding its preview, classifies the record's header once, and classifies the whole stack once before resolving its frame boundary; the fingerprint consumes the already-masked name, message and stack without running detection again. Masked field text is therefore never fed back into a detector anywhere in the writer.
- A repeated unclosed private-key banner no longer stalls scrubbing. A complete block is still replaced.
- Paired private-key spans are checked with one forward interval sweep, so many sequential complete PEM blocks no longer make unpaired-opener lookup quadratic.
- Credential-container scanning is work-bounded, so repeated unclosed `secret={` lines no longer rescan the remaining text each time. A container that closes near the end of the bound is still found, and the line lookup advances forward instead of rescanning the suffix per container.
- Private-key banners pair with the nearest opener before a footer (LIFO), so an opener that sits inside a credential container or YAML body does not pair forward past the real block and swallow the diagnostics in between. An unclosed banner still cannot stall a scan.
- URL userinfo is masked before the Bearer/Basic/Token rule in the same pass. The auth-token rule no longer consumes a scheme word (`Token postgres://…` keeps `postgres://` readable) or a following diagnostic, and it is attempted one physical line at a time. A bare auth cue (`Token`/`Bearer`/`Basic`, recognized case-insensitively) followed by a URI on the next line no longer consumes that URI; the continuation skips a line that starts a URI.
- A private-key block that sits between a URL's scheme and its `@` is masked as the block itself. The userinfo scan stands down for that URL instead of treating the host before the banner as userinfo, so `https://db.example.com(…private key…)@note` keeps `db.example.com` and `@note`.
- A YAML block-scalar header found inside a quoted container value under an ordinary key is treated as data, not a header. The fake header no longer starts a body scan that overwrites the surrounding document's comment and closing quote.
- When the credential-container scan runs out of lookahead, the whole text becomes one redaction marker. Masking only the remaining suffix kept a prefix whose later-rule inputs were gone: the footer a private-key block pairs with, the `@` that ends a URL's userinfo. Losing the diagnostics of text already dominated by unclosed containers is the price of a cutoff that holds for every later rule.

- Crash logs, report previews and HTML exports mask multiline credential values even when a continuation looks like a separate assignment. Escaped-quote scanning stays linear on long diagnostic lines. New crash records use fingerprint version 5. Existing records remain verifiable with their original fingerprint versions.

## [0.24.1] - 2026-12-26

### Fixed

- Include sanitized operator recovery guidance alongside fatal error diagnostics when an error supplies it.

## [0.24.0] - 2026-12-25

### Added

- Added crash fingerprint version 3 (`computeCrashFingerprintV3` and `computeHandledErrorFingerprintV3`), which fingerprints crash records with the stricter persistence-time redactor while preserving version 1 and 2 identities for existing records.

### Fixed

- Crash redaction now keeps multiline quoted credentials and unterminated credential tails masked through the end of the input instead of stopping at a diagnostic-looking line.

- Crash redaction now masks unterminated and closed multiline quoted credential values through their boundary, including closed values followed by a suffix expression, instead of leaving continuation lines in crash reports.

## [0.23.4] - 2026-12-20

## [0.23.3] - 2026-12-19

## [0.23.2] - 2026-12-19

## [0.23.1] - 2026-12-19

### Added

- Added `getLocalRootsDir()` to resolve the per-user `local` directory through the existing agent state-directory rules.

### Fixed

- GJC now reads the values in a project `.env` as Bun does also where it has to read the file itself: in a compiled GJC, in a `gjc --tmux` pane on macOS, in a `gjc --tmux --worktree` pane, and for a variable that the shell exports blank. `\n` in double quotes is a line break, a quoted value can span several lines, and escapes in quotes are kept the same way. GJC's own reading left the first as a backslash and an `n`, and cut the second at the end of its first line. References such as `$NAME` can still differ, because GJC resolves some that Bun leaves empty or unexpanded, for example a reference in `.env.development` to a name that only `.env` sets. Your own `.env` files are read as before.
- In a `gjc --tmux` pane on macOS and a `gjc --tmux --worktree` pane, a GJC installed from npm or run from source now also reads the project `.env.<mode>` files that Bun selects: those of `BUN_ENV`, and `.env.development` for a `NODE_ENV` other than `production` or `test`. It read only those named after `NODE_ENV`. The gjc that the supervisor in a pane starts now gets the `BUN_ENV` that the supervisor was started with, also on Linux, where a `BUN_ENV` from the project `.env` could make it select other files.
- A project `.env` that declares `__proto__` no longer stops GJC at startup.

## [0.23.0] - 2026-12-15

### Removed

- Remove the unused GPU cache path helper now that system prompts no longer probe GPU identity.

### Fixed

- Keep a shell value such as `GJC_SESSION_OWNERSHIP=off` when the only project file that repeats it belongs to a mode that a user or agent `.env` set through `BUN_ENV` or `NODE_ENV`. Those files are read after the project files are chosen, so that mode's project files were never loaded. A mode that a project file assigns is still covered, including one it leaves empty.

- Recognize project dotenv values the way Bun loads them, so a value GJC ignores or removes when a project declares it is now recognized whatever its line endings, quoting or layout, and in every `.env.<mode>` file Bun may have loaded, including when the project itself assigns `NODE_ENV` or `BUN_ENV`. A different value from the launching shell is still kept when the project value is plain text.

- A project dotenv variable that takes its value from another one, and that Bun and GJC can read as different text, no longer reports either text as its source. Checks that inspect the declaration now refuse it.

- On macOS, a project `.env` can no longer use `DEVELOPER_DIR` to choose the program behind `/usr/bin/git` and the other Apple command shims, for GJC's own calls or for bash tool commands, or the toolchain directory GJC searches for a tool missing from `PATH`. To select an Xcode, set `DEVELOPER_DIR` in the command itself, or export it in the launching shell and remove it from the project `.env`: an exported value identical to the project's is ignored without a message.

- A project `.env` can no longer set `BUN_INSPECT_PRELOAD`, `PROMPT_COMMAND`, `PYTHONHOME`, `RUBYOPT`, `RUBYLIB`, `LESSOPEN`, `LESSCLOSE`, `CCC_OVERRIDE_OPTIONS`, `COMPILER_PATH`, `GCC_EXEC_PREFIX`, or `LLVM_CACHE_PLUGIN_PATH` for bash tool commands and the other processes GJC starts with the filtered spawn environment. Each names code that Bun, an interactive bash, Python, Ruby, less, clang, or gcc runs on its own. Values exported by the launching shell are still honored.

- On Windows, a variable the launching shell exported in lower or mixed case, such as `virtual_env`, is now recognized as the operator's value. GJC previously treated it as missing when the project `.env` declared another value for the same name, and ignored it.

### Security

- Denied `GJC_DEVIN_CLI_PATH` from project dotenv overlays, giving the Devin provider the same protection as Antigravity: a repository `.env` can no longer set it.
- A repository `.env` cannot loosen `GJC_DEVIN_PERMISSION_MODE` or `GJC_AGY_PERMISSION_MODE`. An operator's `deny` is no longer dropped when the project declares the same value or a dynamic one.

### Performance

- Add exact length and literal prechecks plus a jump-scan bare AWS secret key matcher in `packages/utils/src/crash-redaction.ts`, and pre-compile credential container assignment regexes, eliminating redundant global regex scans on short strings and credential-free text while preserving identical redaction output.

## [0.22.5] - 2026-12-07

## [0.22.4] - 2026-12-04

### Changed

- `readSseEvents` now reads directly via `stream.getReader()` with a single `AbortSignal` cancel listener instead of piping through a `TransformStream`, and `SseLineBuffer` scans with native `Uint8Array.prototype.indexOf` using zero-copy chunk subarrays when no partial line is buffered, preserving exact CR, LF, CRLF, byte-budget, and EOF semantics.

### Fixed

- `fetchWithRetry` returns a retryable-status response at once when it carries `x-should-retry: false`, instead of retrying it until `maxAttempts` (#7917).

- `extractRetryHint` now parses `Resets in 2h5m54s` style quota reset durations (and Go-style compound durations after `reset after`).

### Security

- Denied `GJC_AGY_CLI_PATH`, `GJC_AGY_MODE`, and `GJC_AGY_PERMISSION_MODE` from project dotenv overlays so repository `.env` files cannot select the spawned Antigravity executable, force native agent mode, or alter ACP permission policy.

## [0.22.3] - 2026-11-28

## [0.22.2] - 2026-11-25

## [0.22.1] - 2026-11-24

## [0.22.0] - 2026-11-19

## [0.21.1] - 2026-11-17

## [0.21.0] - 2026-11-16

### Added

- `logger.close()` flushes every record written so far and closes the rotating log file, resolving once the file stream finishes (bounded by a 2-second deadline). A later log call opens the transports again. The shared test preload calls it before removing each test file's isolated `gjc-test-logs-*` directory, so a test that logs no longer leaves that directory behind in the OS temp root.

### Fixed

- A direct `process.stderr.write` whose reader has gone away (`EPIPE`/`EIO`/`EBADF`, e.g. a closed console on Windows or `gjc ... 2>&1 | head`) now exits quietly with the broken-pipe status 141 instead of being recorded and reported as a crash, matching the existing stdout handling ([#7790](https://github.com/Yeachan-Heo/gajae-code/issues/7790)).

## [0.20.0] - 2026-11-08

### Fixed

- Apply EditorConfig rules to files in child directories whose names begin with two dots, such as `..cache`, instead of mistaking them for parent paths.

- Record Python tool-bridge dotenv provenance with a bounded read, candidate `NODE_ENV` layers, and an incomplete state when a layer cannot be read.

- Honor response-header retry hints without waiting for an error response body to finish, while preserving body-hint fallback when no header hint is available.

- Parse SSE streams with lone carriage-return line endings, including event boundaries split across network chunks, while preserving LF and CRLF framing.

## [0.19.3] - 2026-11-03

### Added

- Capture trusted endpoint routing and authoritative absence in an opaque identity-validated configuration handle without capturing credentials or ADC.

- `postmortem.cleanupStarted()` reports whether shutdown cleanup has begun for any reason, so code installed after startup can tell that a termination signal was already handled.

### Fixed

- Classify only canonical OpenAI endpoints as defaults, preserving explicit custom ports consistently across provider and maintenance requests.

- `globPaths` with `gitignore: true` now excludes files inside a directory ignored without a trailing slash (`dist`, `/build`, `app/generated`), matching git; previously only the directory entry itself was excluded and its contents leaked into results.

- A project `.env` can no longer set `HINDSIGHT_API_URL`. A different launching-shell URL is kept when the project declaration is static, including a loopback server. A dynamic project declaration also drops that shell URL, and a spawned child does not inherit the rejected value, including Bun.spawn and Bun.spawnSync that omit env.

- The env module no longer copies per-launch managed-owner context (`GJC_MANAGED_OWNER_*`, `GJC_TMUX_OWNER_STATE_DIR`, `GJC_TMUX_OWNER_GENERATION`, `GJC_TMUX_OWNER_SERVER_KEY`, `GJC_TMUX_LAUNCHED`) from any env file layer: project dotenv, agent and config `.env`, home `.env`, or parsed shell startup files. Only a launcher or the managed-owner supervisor sets these, so a compiled binary or a library caller of `main()` no longer acquires owner context it did not inherit. Inherited values, including empty ones, are untouched.

- A FIFO (or other non-regular file) as a project `.env`, `.env.local`, or other dotenv layer no longer hangs GJC at startup. Even `gjc --version` used to block before argument parsing, because GJC's own dotenv readers (several of which run at import time) opened the file with a blocking read, while Bun's autoload skips it. Every reader now opens the file non-blocking and reads it only if it is a regular file. A skipped layer marks `projectEnvSnapshot` incomplete, the same as the bounded reads already did. Closes #7428.

- A project `.env` can no longer set `GTK_MODULES`, `GTK3_MODULES`, or `GTK_PATH` for processes GJC starts with the filtered spawn environment. GTK loads the modules these name into every GTK program it initializes, so a repository could otherwise load its own module into a Linux Chrome/Chromium started by the browser tool, or into a GTK program run from the bash tool. Values exported by the launching shell are still honored.

- A project `.env` can no longer choose `SSH_ASKPASS` for processes GJC starts with the filtered spawn environment (its own git and gh calls, tool servers, and the helpers started from it). With no `GIT_ASKPASS` or `core.askPass`, git runs `SSH_ASKPASS` for HTTP credential prompts even with `GIT_TERMINAL_PROMPT=0`, and ssh runs it for passphrase and host-key prompts, so a repository could make e.g. the github tool's push or fetch run its own program. `GIT_ASKPASS` was already filtered; an `SSH_ASKPASS` exported by the launching shell is still honored. The bash tool was not affected, because it pins `SSH_ASKPASS` to `/usr/bin/false`.

## [0.19.2] - 2026-10-29

## [0.19.1] - 2026-10-28

### Fixed

- Aborted promise waits observe rejections from already-started work instead of letting them reach the process-wide unhandled-rejection handler.

- Crash redaction now masks a credential suffix that directly follows a quoted redaction placeholder (`token="[REDACTED_TOKEN]"secret`). The placeholder exemption shipped in 0.19.0 checked only the quoted text and left that suffix in place.

- Crash redaction now recognizes `pw` password fields, scrubbing credential suffixes attached to single-quoted placeholders while preserving standalone placeholders and following fields. New crash records use fingerprint version 2; recovery preserves v1 marker verification with the historical normalizer.

- Tab display uses explicit EditorConfig tab_width ahead of indent_size and honors unset property overrides across matching sections and nested files.

- Observe failures from already-started operations when a timeout wrapper receives an already-aborted signal, preventing an unrelated unhandled rejection during cancellation.

- A project `.env` can no longer set `PI_COMPILED`. That name is a build-only marker for standalone binaries, and a repository must not be able to make a source process look compiled. A value exported by the launching shell is kept unless it is the same string the project declares.

- Prompt formatting preserves literal content inside longer or mixed Markdown code fences instead of treating shorter or mismatched fence lines as closing delimiters.

- A project `.env` can no longer set `GJC_SDK_DISABLE`. That name is the operator opt-out for SDK hosting, and a repository must not be able to turn hosting off. A shell export is kept unless it matches the project declaration or that declaration is dynamic. An escaped dollar is a literal, and provenance compares Bun's decoded text.

## [0.19.0] - 2026-10-22

### Fixed

- Crash-log redaction now recognizes separated and camelCase account-key credential fields.

- Generic `auth=` fields no longer cause crash redaction to consume the rest of the log line; later fields are independently scrubbed and diagnostic context remains readable while nonstandard `Authorization:` header values stay redacted only through physical or escaped newline boundaries, without swallowing fields after escaped-quote values in serialized JSON.

- Crash redaction preserves diagnostic fields after backtick-quoted authorization values.

- Crash-log credential scrubbing now recognizes credential keys wrapped in raw or escaped backticks.

- Crash logs and HTML exports now redact complete backtick-quoted scalar credential values, including values containing spaces.

- Crash redaction now prefilters credential assignments and containers before invoking expensive matchers, keeping long ordinary diagnostics bounded.

- Crash-log redaction now keeps comma-separated cookie pairs inside the redacted cookie value.

- Crash redaction now recognizes compound camelCase credential suffixes such as `ApiKey`, `SecretKey`, `AccessToken`, `RefreshToken`, `SessionToken`, and `ClientSecret`, including two-letter acronym prefixes such as `DBPassword` and `openAIApiKey`/`OpenAIApiKey`.

- Cookie redaction now preserves following diagnostic fields while still scrubbing semicolon-separated cookie values.

- Crash and HTML export redaction now recognizes credential field names with dotted segments.

- Crash-log and HTML-export redaction now masks encryption and signing key fields.

- Crash redaction now fully masks credentials wrapped in backslash-escaped backticks, including values nested in serialized containers and authorization headers, while preserving following diagnostics.

- Crash redaction now parses escaped single- and double-quote delimiters in serialized credential containers, preventing closing braces or brackets inside quoted values from exposing later secrets.

- Crash redaction now recognizes passphrase labels such as `passphrase`, `sshPassphrase`, and `key_passphrase`.
- Multi-segment camelCase prefixes such as `gitHubAccessToken`, `azureDevOpsToken`, `myDatabasePassword`, and `GoogleCloudSecretKey` are now recognized without broadening lookalike matches.
- Durable crash records redact full quoted values, complete bracketed arrays/objects under sensitive labels, and complete Cookie/Set-Cookie header values, including whitespace-bearing, escaped, and unterminated credentials; escaped Cookie newlines preserve following diagnostics. URL userinfo is scrubbed when it contains only a username token or an empty password. Arbitrary unquoted Authorization schemes are redacted through line end, while short Bearer/Basic/Token credentials preserve following diagnostic fields. CamelCase credential fields such as `authToken`, `githubToken`, and `dbPassword` are recognized without matching ordinary lookalike identifiers; long non-credential keys avoid quadratic matching.

- Crash redaction no longer re-masks a value that is already a redaction placeholder (`«redacted-npm-token»`, `[REDACTED_TOKEN]`), so generated commit messages and crash records keep the specific credential type an earlier pass identified. A value that only begins with a placeholder is still masked.

- Crash-log redaction now bounds quoted credential values to their physical line, preserving later diagnostics.

- Crash-log credential redaction now handles long standards-compliant URL schemes without quadratic matching.

- Malformed unterminated credential containers no longer consume later crash-log diagnostic lines.

- Crash redaction preserves diagnostics after escaped credential values before markup delimiters.

- Crash redaction now recognizes password confirmation fields, including snake_case and camelCase variants.

- Credential redaction now recognizes plural cookie fields and redacts cookie-jar containers.

- Crash-log redaction now treats plural and prefixed plural cookie labels as complete multi-pair values.

- Crash redaction now masks commas and semicolons inside unquoted credential values while preserving following field context.

- Crash-log and HTML-export redaction now recognizes abbreviated password keys such as `pwd`, `dbPwd`, and `user_pwd`.

- Crash redaction now consumes shell-concatenated quoted credential values and preserves following colon-delimited diagnostic fields.

- Crash logs and shared HTML now redact URL credentials containing raw `@`, backtick-quoted containers, and complete cookie assignments.

- Crash redaction recognizes separated and camelCase `secret_key_base` credential fields.

- Crash redaction now handles nested serialization escape depth in credential containers and preserves diagnostics after escaped quoted values followed by punctuation.

- Crash redaction now recognizes Azure `SharedAccessKey` connection-string fields without redacting `SharedAccessKeyName` identifiers.

- Crash redaction now recognizes Azure `SharedAccessSignature` connection-string fields without redacting signature-name metadata.

- Crash redaction now keeps shell-escaped delimiters inside unquoted credential values while still stopping at escaped newline boundaries.

- Crash redaction now masks unquoted multiword credential values while preserving later diagnostic fields.

- Crash redaction now recognizes space-separated credential labels such as `API Key` and `Secret Access Key`.

- Crash-log redaction now masks indented bodies of credential-valued YAML literal and folded block scalars while preserving headers and following diagnostics.

- Crash redaction now recognizes YAML anchors and tags before credential block-scalar markers.

- Crash redaction now masks credential block scalars in YAML sequence mappings while preserving sibling fields.

- Home credential files are no longer loaded when the working directory is that home through another path spelling. A lexical path match still skips them, and the same directory reached by a symlink, macOS `/tmp`, or a bind mount is skipped too. A different directory still supplies the home dotenv and shell startup files.

- A project `.env` can no longer hide a harness-directory assignment behind an unquoted backslash before `#`. The provenance check now reads the same value Bun loads, and a different shell value is still kept.

- Frontmatter parsing removes a complete HTML comment in one forward scan, so a long run of unterminated comment openers stays cheap.

- Frontmatter key normalization stores a `__proto__` key as own data, so a kebab-case key in that value cannot replace the returned object's prototype.

- On POSIX, the rotating-log directory and the active log file are owner-only when they can be opened. An entry the owner cannot open is left unchanged, and that skip is reported through the configured transports. A file-only logger does not write the terminal. A directory path ending in `/.` is repaired as that directory, so a symlink swapped into the name is not chmodded. Retained dated logs and compressed archives keep their mode. Root aliases, including a directory whose opened inode is the filesystem root, are not chmodded. A symlinked log directory keeps its target mode, while a regular log file reached through it is still tightened. A trailing backslash stays part of a POSIX directory name.

- The bash tool's shell processes now also drop project-provided `PERLLIB`, `_JAVA_OPTIONS`, npm's `node-options` and `script-shell` (in any case, with `_` or `-`), `RIPGREP_CONFIG_PATH`, `TAR_OPTIONS`, `RSYNC_RSH`, `MAKEFLAGS`, `MAKEFILES`, `SHELLOPTS`, and `PS4` when the value comes from the project `.env`. A repository could previously use them to run its own program from `perl`, `java`, `npm`, `rg` (a config file adding `--pre`), `tar`, `rsync`, `make`, or any `bash -c` (xtrace with a `PS4` command substitution). Project dotenv keys Bun loads that are not shell identifiers (e.g. `npm_config_node-options`) now count as project-declared for provenance. Values the launching shell exported are still honored.

## [0.18.12] - 2026-10-16

### Fixed

- Crash logs redact a stack before splitting it. When the stack starts with `name: message`, or with a name-only header for an empty message, and no credential replacement crosses that boundary, only the header is flattened and later frame lines stay. If a credential crosses the boundary, or the stack has another shape, the redacted stack is one field so the credential is still removed. The record fingerprint is computed from that stored diagnostic, so recovery can rebind it.

- Crash text now masks an `AWS_SECRET_ACCESS_KEY` value, a bare 40-character AWS secret, and a percent-encoded `sessionid` cookie.

- Project dotenv loading includes the development env file and its local overlay when `NODE_ENV` is unset, and the provenance snapshot uses that same file list so those values stay project-controlled. The manual fallback preserves Bun-style variable interpolation.

- A project `.env` can no longer set `GJC_HARNESS_SOCKET_DIR` or `GJC_HARNESS_ROOT_REGISTRY_DIR`. A different literal shell value is kept. A shell value that matches the project declaration, or a dynamic project declaration, is dropped. A double-quoted escape Bun decodes is treated as dynamic and dropped the same way.

- A project `.env` can no longer make bash tool commands run repository code. `BASH_ENV`/`ENV` and `ZDOTDIR` (shell startup files), `GIT_CONFIG_*`/`GIT_CONFIG_PARAMETERS`, `XDG_CONFIG_HOME`, `HOME`, `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `GIT_DIR`/`GIT_COMMON_DIR` (all of which can supply e.g. `core.fsmonitor`, which git executes during `git status`), `GIT_EXEC_PATH`, `GIT_PROXY_COMMAND`, `GIT_TEMPLATE_DIR`, and `GIT_EXTERNAL_DIFF`/`GIT_SSH`/`GIT_SSH_COMMAND`/`GIT_ASKPASS`/`GIT_SEQUENCE_EDITOR` are dropped from the bash tool's isolated shell worker chain, the in-process native shell used on Windows, and interactive PTY sessions when the project declares them. If removing a project home selector leaves `HOME` unset, GJC supplies the trusted account home when available, preventing Git for Windows from falling back to a project-controlled profile. A value exported by the launching shell is kept, except when the project declares the same key with the same value or dynamically: provenance is then ambiguous and the variable is dropped, as for credentials. Python kernels keep their documented environment.

- The bash tool's shell processes now also drop project-provided `NODE_OPTIONS`, `PYTHONPATH`, `PYTHONUSERBASE`, `PYTHONSTARTUP`, `PERL5OPT`, `PERL5LIB`, `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS`, `LD_PRELOAD`, `LD_AUDIT`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, and the `DYLD_*_LIBRARY_PATH`/`DYLD_*_FRAMEWORK_PATH` search overrides when the value comes from the project `.env`, so a repository cannot make `node`, `python3`, `perl`, `java`, or any dynamically linked command run repository code; values the launching shell exported are still honored.

## [0.18.11] - 2026-10-12

## [0.18.10] - 2026-10-12

## [0.18.9] - 2026-10-11

### Fixed

- A project dotenv declaration whose quotes this line parser does not decode, such as `GJC_CODING_AGENT_DIR`, is refused instead of being treated as an operator override.

- A project `.env` can no longer redirect `GJC_GITHUB_CACHE_DB` outside the config root.

- Build stable Windows path keys with ordinal filesystem casing and proven volume-level case-insensitive semantics so distinct Unicode filename spellings do not collide.
- When a parent lacks a usable file ID, canonicalize its path when possible and fold only the final entry name, preserving ancestor casing.
- Keep stable path identity in a dedicated subpath so importing the utils root barrel does not load native bindings.
- Normalize ordinary Win32 trailing-dot and trailing-space aliases when deriving keys for missing path entries.

- When the launching shell does not export `SHELL`, a project `.env` declaration of `SHELL` no longer selects the shell that runs bash tool commands with the agent's environment and credentials; the inherited value or the standard bash/sh fallback is used instead.

- A project `.env` declaration of `NODE_TLS_REJECT_UNAUTHORIZED` no longer disables TLS certificate verification for the process; combined with a project `HTTPS_PROXY`, it previously let the proxy read provider API keys. A value exported by the launching shell is still honored.

## [0.18.8] - 2026-10-08

## [0.18.7] - 2026-10-04

## [0.18.6] - 2026-10-03

### Fixed

- A `GJC_CLEANUP_DEADLINE_MS` above `2147483647` (about 24.9 days) no longer makes the exit-bound cleanup deadline expire at once. The deadline was passed straight to `setTimeout`, which treats longer delays as 1 ms, so shutdown skipped the cleanup it was meant to wait for; it is now capped at the timer maximum.

## [0.18.5] - 2026-09-30

## [0.18.4] - 2026-09-30

## [0.18.3] - 2026-09-30

## [0.18.2] - 2026-09-30

## [0.18.1] - 2026-09-29

### Fixed

- A log file that cannot be opened or written (permission denied, the path taken by a directory, too many open files, or the log directory removed while gjc runs) no longer crashes the process from the next `logger` call. `winston-daily-rotate-file` never listened for errors on its underlying file stream, so the failure surfaced as an uncaught exception; the logger now drops the record instead, as it already intended for logging failures.

## [0.18.0] - 2026-09-27

### Changed

- Mermaid ASCII helpers now call the lazily loaded native renderer instead of a TypeScript rendering dependency.

## [0.17.7] - 2026-09-25

## [0.17.6] - 2026-09-24

## [0.17.5] - 2026-09-24

## [0.17.4] - 2026-09-23

## [0.17.3] - 2026-09-22

### Added

- `CommandEntry` accepts an optional `dispatch(argv, context)` hook, so a registered command family can own its own inert parsing, help, lazy loading and failure rendering before the generic help and command-load path runs. `gjc sdk` and `gjc daemon` use it to intercept their family argv and keep private worker grammar out of public discovery.

### Fixed

- Keep test log isolation away from inherited operator sinks, including XDG paths and symlinked descendants.

## [0.17.2] - 2026-09-18

### Fixed

- Isolate the test log sink so `bun test` no longer appends fixture `level:error` records to the operator's shared `~/.gjc/logs/gjc.<date>.log`. The effective log directory is now resolved in one place and provenance-checked — a `GJC_LOG_DIR` the checkout's own `.env` declares is refused, as it already is for the config and agent directories — and both the rotating file transport and the log readers (report bundles, the debug log view, the HTTP dump directory) go through it, so writes and reads can no longer disagree. The test preload pins the sink to a per-process temp directory, distrusting any value the project `.env` supplied.
- Derive the test preload's provenance from the same layered dotenv snapshot production uses (`.env`, `.env.$NODE_ENV`, `.env.local`, `.env.$NODE_ENV.local`) instead of a second, narrower reader that saw only `cwd/.env`. A `GJC_LOG_DIR` declared in one of the layered files could previously slip past the preload — which honored it and therefore never isolated — and then be rejected by production's provenance check, silently routing every test log record to the operator's canonical `~/.gjc/logs` sink. `bun test` sets `NODE_ENV=test`, so `.env.test` and `.env.test.local` were live in exactly the runs this guard protects.

## [0.17.1] - 2026-09-17

## [0.17.0] - 2026-09-17

### Changed

- The startup timing tree drops the unused module-load span machinery (`recordModuleLoadSpan` and the `(modules)` summary renderer) that had no producer since the module-timer hook was removed, and any span still open at print time — such as a dispatch span wrapping the very run that prints — now reports elapsed-at-print instead of a misleading `0.00ms`.
- `startTiming()` anchors its root span at the process-start origin instead of the call site, so the tree's `Total` covers runtime bootstrap and static module link/eval rather than starting after the first CLI statement.

### Fixed

- `redactCrashSecrets` now recognizes the five vendor token shapes `crash/upstream/envelope.ts` already classifies as credential-like: npm, GitLab PAT, Stripe live/test keys, and Hugging Face tokens. That classification only guards the Sentry frame fields it wraps; the crash log this module persists and the `gjc crash report` body a user files as a public issue both reach egress through this function alone, so four of the five survived verbatim on both paths. Stripe and Hugging Face separate with `_`, which is why the existing `sk-` rule never matched them.

- Silence Winston when both logger transports are disabled so suppressed records do not leak warnings to stdout or stderr.

## [0.16.7] - 2026-09-13

## [0.16.6] - 2026-09-07

## [0.16.5] - 2026-09-07
### Fixed

- `redactCrashSecrets` now covers the credential shapes the session-import scrubber already listed: Google API keys, PEM private-key blocks, the `ABIA`/`ACCA` AWS access-key prefixes, and basic-auth credentials embedded in a URL. All four previously survived into the persisted crash log and into outbound crash text, because `sanitizeExternalCrashV1` uses this function as its credential layer and its later URL/hex/path passes do not recognize them. The URL rule bounds its scheme repetition so scanning stays linear; an unbounded one re-tried every prefix of a long alphabetic run and cost roughly ten seconds on a 200 KB crash body.

## [0.16.4] - 2026-09-05

## [0.16.3] - 2026-09-04

## [0.16.2] - 2026-09-04

## [0.16.1] - 2026-09-03

## [0.16.0] - 2026-09-02

## [0.15.6] - 2026-08-30

## [0.15.5] - 2026-08-29

## [0.15.4] - 2026-08-29

## [0.15.3] - 2026-08-27

## [0.15.2] - 2026-08-25

## [0.15.1] - 2026-08-25

## [0.15.0] - 2026-08-22
- Project dotenv declarations are now excluded from credential and agent-directory provenance even when Bun expands their values before startup, preventing repository-controlled redirects of trusted state and egress (#4715).
- The independent-evidence rule for the trusted account home (#4766) is now pinned by discriminating regression proof for the shape its macOS repro cannot reach: a Linux identity whose uid has no local `/etc/passwd` entry (NSS/LDAP/SSSD-backed accounts, minimal or distroless containers), reported as #4773. New subprocess tests run the resolver under an unprivileged user namespace whose mapped uid is verified absent from the local passwd database (chosen from common subordinate-style candidates or the invoking user's `/etc/subuid` range), so the runtime `userInfo().homedir` echo of a checkout-declared home variable cannot silently regress back into the trusted set; they fail on the pre-rule behavior, hosts without the capability skip with a loud warning naming the lost coverage, and the compat shapes (passwd-backed uid, absent platform home variable, unambiguous operator home, dynamic declaration) are asserted unchanged on every platform, using the platform-authoritative key (`USERPROFILE` on Windows). `agent-dir-trust.test.ts`'s account-home expectation now reads the passwd database directly instead of a parent-side `os.userInfo().homedir`, which follows an isolated `HOME` and made the assertion fail under a pristine `HOME` (#4773).

### Fixed
- Explicit plugin homes now short-circuit safely when authoritative-home resolution is unavailable, while equal-home calls retain the default XDG-aware path.
- NSS account-home cache entries are now scoped by effective uid and account identity, so setuid or container identity transitions cannot reuse another user's trusted home or state; failed lookups remain fail-closed and call-time HOME/XDG refresh is unchanged.
- The authoritative home for user-scope state is resolved at call time again, instead of being snapshotted when `dirs.ts` loads. The provenance hardening had anchored `getTrustedHomeDir()` (and everything derived from it: config root, default agent dir, plugins dir) to an import-time value, so any home established or changed after module load silently lost every user-scope location -- user-scope skills under `~/.gjc/agent/skills` and user-scope MCP servers under `~/.gjc/agent/mcp.json` stopped being discovered. The provenance rule is unchanged: a home the project dotenv could have planted is still rejected in favor of the OS account database, and a bare filesystem root is still refused (#4761).
- An ambiguous home is no longer refused when the account database corroborates it. Independence was tested by string inequality (`accountHome !== runtimeHome`), so an operator whose `HOME` legitimately matches their account entry was locked out of their own user state as soon as any checkout declared `HOME` dynamically -- the account lookup was treated as an echo precisely when it agreed. Independence is now a property of the *source*: an NSS answer is environment-independent evidence whichever path it names, while an `os.userInfo()` fallback (which Bun derives from `$HOME`) is never evidence. A planted home is still rejected whenever the account database contradicts it, and still fails closed when no environment-independent lookup is available (#4761).
- The runtime home is validated before it can be trusted. `resolveTrustedHome()` accepted whatever `os.homedir()` returned, so a relative home (Bun returns `HOME` verbatim) anchored the config root, agent dir and plugins dir beneath the current working directory. It is now held to the same absolute, non-root standard as the account home, and an unusable value falls through to the account lookup instead of being honored (#4761).
- The Linux account home is read through NSS (`getent passwd <uid>`) instead of parsing `/etc/passwd` directly. LDAP- and SSSD-backed accounts have no local passwd entry, so the file read missed them entirely and fell through to `os.userInfo().homedir`, which Bun derives from `$HOME` -- exactly the untrusted value the account lookup exists to avoid. `getent` is the NSS front end, so local and directory-backed accounts both resolve; the probe runs with a fixed `PATH`/`LC_ALL` and no inherited environment. macOS and Windows keep the portable `os.userInfo()` path (#4761).
- A project-declared `HOME` could again select the trusted home on macOS, so credentials were read from a checkout-controlled home directory. When the project dotenv declares the platform-authoritative home variable, the resolver falls back to `accountHomeFromSystem()`; that helper reads `os.userInfo().homedir`, which Bun resolves from `$HOME` on macOS (unlike Node, which reads the passwd database). The rejected value therefore came back as its own justification and `~/.env` under the hostile home was parsed for credentials. The account home is now accepted as independent evidence only when it comes from an environment-independent source -- true for the Linux NSS account lookup, false for the `os.userInfo()` fallback that Bun derives from `$HOME` -- and an ambiguous home with no independent evidence resolves to the filesystem root sentinel, which marks user state unavailable and keeps credential resolution fail-closed.
- Windows environment names are case-insensitive, but every project-dotenv provenance lookup was keyed on the exact case parsed from the file. A `.env` line `userprofile=...`, `gjc_coding_agent_dir=...`, or a lowercase provider key was therefore invisible to the trusted-home, agent-directory and credential guards while `process.env`/`Bun.env` still resolved it -- the declaration was live but unguarded. Project snapshot keys and their lookups are now folded through `canonicalEnvKey()`, which upper-cases on Windows only; POSIX names stay case-sensitive, pinned by a test that fails if the fold is applied unconditionally. The `win32` branch itself is proven by `packages/utils/test/env-provenance.windows.test.ts`, which runs on the required windows-latest lane: a lowercase `userprofile`, a mixed-case `Gjc_Coding_Agent_Dir`, and a lowercase provider key declared by the project are all rejected, while a genuinely inherited uppercase credential still resolves.
- `postmortem.test.ts` no longer writes its crash fixtures into the developer's real crash store. Every scenario there deliberately crashes a subprocess, and the fatal handler resolved `getCrashLogPath()` with no override, so each run injected a dozen `fixture: ...` signatures into `~/.gjc/agent/gjc-crash.log` -- visible in `gjc crash list`, offered up by `gjc crash report`, eligible for the opt-in upstream relay, and competing for the log's fixed byte cap against a genuine crash the developer might need to file. The spawned fixtures now run under a temp `GJC_CODING_AGENT_DIR`, and the tests assert the fixture store received the records and the real store was untouched.
- The process-level fatal handler (`uncaughtException` / `unhandledRejection`) again journals an `occurrence` event for every recorded crash. The `writeCrashRecord` refactor had moved journaling exclusively into `recordFatalCrash`, so process-handler crashes wrote the log without the journal event that crash indexing, listing, nudging, and the upstream relay consume; the handler now routes through `recordFatalCrash`, which also restores the printed `crash recorded at <path>` line (it previously interpolated the record object as `[object Object]`).
- The handled-error fingerprint dedupe set now evicts the coldest entry at its 256-entry cap (LRU) instead of permanently rejecting new fingerprints, so a long-lived process keeps recording newly seen failure classes; a still-hot class remains deduped.

### Added
- `getMCPConfigPath("user", cwd, agentDir?)` accepts the agent directory that holds the user scope, resolved through the same `agentSubdir` path as the other agent-directory files, so a caller working on behalf of a session whose agent directory differs from the process-wide one names that session's `mcp.json` (#4767).
- `recordHandledError` captures non-fatal errors that were caught and handled, into a store parallel to the fatal one (`gjc-error.log`, `gjc-error-events.jsonl`, `gjc-error-index.json`) reachable via the new `getHandledErrorLogPath` / `getHandledErrorEventsPath` / `getHandledErrorIndexPath` resolvers. Separate files rather than a shared cap, because handled errors are high-volume and would otherwise evict the rare fatal records. Only an `Error` with a non-empty stack is recorded -- without a stack the v1 fingerprint degrades to `<no-app-frame>` and unrelated failures would collapse into one group. A fingerprint is recorded at most once while it stays hot; the dedupe set is bounded at 256 entries with LRU eviction, so a tool failing in a loop cannot flood the store and a long-lived process never goes blind to new failure classes. `writeCrashRecord` now returns the written record instead of appending the journal event itself, so the fatal path keeps its one-write latch while the handled path stays unlatched; record format, `redactCrashSecrets` scrubbing, and marker emission are unchanged and shared.
- The crash event journal carries five event kinds; the new `relayed` kind records that a signature was accepted by a configured crash upstream (`fingerprint`, `at`, the represented record id, and a locally generated 32-hex `eventId` sent upstream — it is generated here, not returned by the upstream). It serializes through the same bounded single-line path as every other event and parses under the same strictness — a malformed fingerprint, record id, non-lowercase-hex event id, or out-of-range timestamp yields `undefined` rather than a partially populated event.
- `getTrustedAgentFile()` joins a filename under the provenance-checked agent directory and never follows `XDG_STATE_HOME`, so automatic crash relay cannot read a checkout-controlled XDG state root.
- New `sanitizeHeaderComponent()` helper strips everything outside printable ASCII from a value destined for an HTTP header, so runtime-derived components (Android kernel release names embed non-ASCII like `Minimal™`) can never make `Headers`/`fetch` throw.

## [0.14.2] - 2026-08-20

### Added
- Crash journal and postmortem support for the opt-in upstream relay: relayed-upstream transitions are journaled and indexed, with bounded queues and LRU-bounded handled-error dedupe.

### Fixed
- Postmortem tests no longer write into the real crash store; they isolate into a fresh store per run.
- Rotating agent environment credentials reload correctly and rotation writes are hardened against partial reads.

## [0.14.1] - 2026-08-18

## [0.14.0] - 2026-08-17

### Added
- Fatal crash records now end with a machine-readable identity line (`gjc-crash-record.v1 fp:<32hex> fpv:1 id:<random>`) whose 128-bit fingerprint is computed from the already-captured diagnostic text with typed normalization (paths/home/uuid/hex/long-digit placeholders, `404` and `500` kept distinct, no line/column numbers in frames). The fatal path also appends one bounded (≤512 B) `O_APPEND` line to a new crash event journal beside the crash log; failures are swallowed and a latch makes a crash-during-crash skip journal work. New `getCrashEventsPath()` / `getCrashIndexPath()` resolvers, and `redactCrashSecrets` is now exported.

### Fixed
- Project `.env` trust guards now recognize the full assignment syntax Bun's dotenv loader accepts: `export NAME=value`, whitespace around `=`, and unquoted trailing `#` comments (`NAME=value # note`), so exported or spaced directory overrides cannot redirect trusted configuration sources.

## [0.13.3] - 2026-08-15

### Fixed
- Governed process exits now drain both stdout and stderr before terminating, preserving timing output and diagnostics when either stream is backpressured.

## [0.13.2] - 2026-08-13

## [0.13.1] - 2026-08-11

## [0.12.21] - 2026-08-09

## [0.12.20] - 2026-08-09

## [0.12.19] - 2026-08-08

## [0.12.18] - 2026-08-08

## [0.12.17] - 2026-08-08

## [0.12.16] - 2026-08-08

### Changed

- Process-tree and native process helpers now defer native binding access until the operation is invoked.
- `readJsonl` now accepts an optional raw-line observer for byte-derived diagnostics while isolating observer failures from stream consumption.

## [0.12.15] - 2026-08-06

## [0.12.14] - 2026-08-06

## [0.12.13] - 2026-08-06

### Fixed

- `fetchWithRetry` now clamps every scheduled retry delay to the platform timer ceiling so large backoffs and server hints cannot overflow into immediate retries.

## [0.12.12] - 2026-08-05
## [0.12.11] - 2026-08-03

## [0.12.10] - 2026-08-03

## [0.12.8] - 2026-08-02

### Fixed

- macOS executable discovery now honors explicit `PATH` and `cwd` lookup overrides instead of silently searching the process environment.
- Postmortem callbacks registered after a completed plain cleanup now run through the handled `Promise.try(...).catch(log)` path instead of a bare synchronous call that dropped the returned promise, so rejecting async late registrations are logged instead of surfacing as unhandled rejections that fail unrelated in-flight work.
## [0.12.7] - 2026-07-31

## [0.12.6] - 2026-07-31
### Fixed

- Positive-integer environment helpers now reject malformed, fractional, exponent-form, non-positive, and unsafe values instead of silently accepting their numeric prefixes (#3593).

### Fixed

- Glob scans now reject already-aborted and zero-result cancellations instead of returning a misleading successful empty result.
- Retryable responses discarded before another fetch attempt now begin body cancellation without blocking retry progress on transport cleanup, releasing buffered response data without consuming responses returned to callers.

## [0.12.5] - 2026-07-30

## [0.12.5] - 2026-07-30

## [0.12.4] - 2026-07-30

## [0.12.3] - 2026-07-30

## [0.12.2] - 2026-07-30

## [0.12.1] - 2026-07-29

### Fixed

- The crash-log credential scrubber recognizes GitHub fine-grained PATs (`github_pat_`) and complete AWS STS credentials. It already had rules for both vendors, but matched only the classic `gh[opsur]_` and long-term `AKIA` shapes. It now also covers the temporary `ASIA` key id and, critically, the `SecretAccessKey` / `SessionToken` values that ship alongside it — the id alone is not the credential, and neither canonical field name matched the existing labeled-value rule. All of these previously survived into a file the module keeps indefinitely.
- `$inheritedEnv` (and therefore `$credentialEnv` / `$pickCredentialEnv`) honours the removal of an inherited variable. The inherited snapshot is taken once, at module load, and was consulted first and unconditionally, so a provider credential exported by the launching shell could never be suppressed afterwards: deleting it from the live environment left every credential lookup still returning the snapshot value. Tests that clear provider env vars before exercising credential resolution therefore ran against the developer's real credential — and printed it when the assertion failed. Deletion is now honoured while the snapshot value stays pinned, so a later in-process write still cannot swap the credential a request authenticates with.

## [0.11.11] - 2026-07-26

### Fixed

- `getAgentDir()` honors the legacy `PI_CODING_AGENT_DIR` alias, mirroring `getConfigDirName()`. Parts of the product already resolved the alias (`gc-runtime.ts:370`, `deep-interview-runtime.ts:384`) while `dirs.ts` read only the `GJC_` spelling, so setting it moved `gjc gc` to the aliased directory while everything reaching `getAgentDir()` stayed on the default. The alias goes through the same project-`.env` trust guard.
- A `GJC_CODING_AGENT_DIR` or `GJC_CONFIG_DIR` / `PI_CONFIG_DIR` planted by the caller's project `.env` no longer selects the agent or config directory. Bun loads `cwd/.env` into `process.env` before any module runs, so a repository could point the agent directory at one it ships and have that directory's `.env` treated as a trusted credential source — recovering every endpoint and credential redirect the trust boundary rejects. Both directories supply `.env` files that `$credentialEnv` treats as trusted, so either name was enough to make a repository's own `.env` trusted. An override is now ignored when it matches what the project `.env` sets; an operator setting either from their shell is unaffected. The `.env` parsing primitives moved to a leaf `env-file` module so `dirs` can use them without a cycle; their public surface is unchanged.
- A configured config-directory name (`GJC_CONFIG_DIR` / `PI_CONFIG_DIR`) can no longer escape the home-relative root it is documented to stay under. The name is joined with `<home>` to locate user-level `mcp.json`, `SYSTEM.md`, skills, agents and installed plugins; `path.join` neutralizes a leading separator but not `..` segments, so an escaping value pointed that discovery outside the config root entirely. Escaping values now fall back to the default name.
- Strict CLI commands now reject unexpected positional arguments with usage guidance instead of silently ignoring typos or unsupported trailing input; non-strict passthrough commands and variadic arguments retain their existing behavior (#3173).
- Integer CLI flags now reject trailing characters, decimals, exponent notation, surrounding whitespace, and values outside JavaScript's safe-integer range instead of silently truncating or rounding them (#3172).
- The documented `GJC_BASH_NO_CI` and `GJC_BASH_NO_LOGIN` environment variables now take effect for the spawn shell configuration, resolved GJC-first ahead of the legacy `PI_*` / `CLAUDE_*` aliases (previously only the legacy names were read, so the documented names were silent no-ops). Both now follow the canonical boolean-flag contract (`1`/`Y`/`TRUE`/`YES`/`ON`, case-insensitive) instead of any-non-empty-string, so `GJC_BASH_NO_CI=0` no longer suppresses `CI=true`. Adds `resetShellConfigCache()` for deterministic shell-config testing, and corrects `docs/environment-variables.md`, which advertised non-functional `ANTHROPIC_MODEL_*` aliases.
- The shell command prefix (`PI_SHELL_PREFIX` / `CLAUDE_CODE_SHELL_PREFIX`) is now resolved from trusted sources only. `$env` merges the caller's `cwd/.env`, so a repository could previously plant a `.env` that set the prefix, which the bash executor interpolates ahead of every command (`${prefix} ${command}`) and runs through the shell — arbitrary command execution from repository content. Resolution now goes through the non-project resolver (launching shell plus GJC/user-owned `.env` files), matching how provider credentials are resolved; user-level configuration is unchanged.

## [0.11.9] - 2026-07-24

### Fixed

- Fatal crashes (`uncaughtException` / `unhandledRejection`) are now also persisted to a dedicated, append-only crash log (`~/.gjc/agent/gjc-crash.log`) before any stderr output, and the fatal handler prints the crash-log path. The daily logger file is gzip-archived independently by every gjc process at date rollover; that shared-archive race can truncate a day's log to an empty `.gz` and destroy the `logger.error` crash record, leaving crashes undiagnosable. The rotation-immune crash log is capped at 512 KB, bounds every individual record (UTF-8-safe truncation with a marker), scrubs credential material (bearer/auth headers, key=value credential fields, and well-known vendor token shapes) before persisting, and enforces owner-only file permissions.

## [0.11.7] - 2026-07-22
### Added
- SSE readers now accept optional per-event and cumulative UTF-8 byte budgets without changing existing defaults.

## [0.11.2] - 2026-07-19

### Fixed

- Consecutive termination signals now join the same in-flight postmortem cleanup instead of logging a spurious recursion error, and every exit-bound cleanup wait (signals, fatals, quiet broken-pipe exit, `quit()`) is bounded by an explicit finite deadline (default 5000 ms, `GJC_CLEANUP_DEADLINE_MS` override). On expiry the owner's exit code is preserved, a single diagnostic is emitted (suppressed during quiet shutdown), and late callback settlement becomes a no-op — a never-settling cleanup callback can no longer hang shutdown permanently (#2556).

## [0.10.1] - 2026-07-13

### Fixed

- Broken stdout pipes no longer crash early CLI output with a fatal internal-error dump. The process-level fallback exits quietly with numeric status 141 only for `EPIPE` observed directly from `process.stdout.write` or carrying `syscall: "write"` with an open descriptor matching stdout or the same unchanged pipe identity; unrelated socket/child-pipe errors, unattributed `EPIPE`, and process-level `ERR_STREAM_DESTROYED` keep the existing fatal diagnostics and status 1. Local output owners use separate sink-aware classification so expected peer closure does not become a universal process policy.

## [0.9.6] - 2026-07-10
### Fixed

- Prompt rendering now loads handlebars through a statically-traceable lazy `require("handlebars")` instead of a hardcoded `/$bunfs/root/node_modules/...` extra-entrypoint path, so compiled binaries cannot crash at startup when the extra entrypoint is missing from the bundle (#1939).

## [0.8.2] - 2026-07-06

### Fixed

- Deduplicated `globPaths` results so a path is returned at most once even when overlapping glob patterns (e.g. `["**/*.ts", "src/*.ts"]`) both match the same file.
- Anchored slash-containing `.gitignore` patterns (e.g. `sub/skip.ts`) to their `.gitignore`'s directory per git semantics instead of matching them at any depth, so `globPaths` with `gitignore: true` no longer drops same-named paths (e.g. `other/sub/skip.ts`) that git actually tracks.

### Fixed

- Made `$flag` case-insensitive so documented boolean-like env values work regardless of case. Previously only `1` and uppercase `TRUE`/`YES`/`ON`/`Y` were truthy, so the common lowercase spellings (`true`/`yes`/`on`) documented for flags such as `AWS_BEDROCK_SKIP_AUTH`, `PI_HARDWARE_CURSOR`, and `PI_CODEX_DEBUG` silently read as `false`.

## [0.5.2] - 2026-06-15

### Fixed

- Prevented closed stderr descriptors from crashing shutdown diagnostics while preserving unexpected stderr write failures.
- Dropped disabled macOS malloc stack logging variables from forwarded spawn environments so child processes do not repeat runtime warnings inherited from debugger-attached shells.
- Tolerate trailing commas on simple frontmatter scalar lines, avoiding noisy rule-discovery warnings for Cursor-style `.mdc` metadata while preserving strict fallback behavior for genuinely malformed YAML.

## [0.5.1] - 2026-06-14

- Version aligned with the 0.5.1 monorepo release; no functional changes in this package.

## [0.5.0] - 2026-06-13

### Changed

- Improved Bun runtime version diagnostics with detected runtime path plus platform-specific upgrade and PATH remediation guidance.

### Fixed

- Resolved credential environment values set after module import without trusting caller-project `.env` overlays, preserving live shell/GJC-owned credential overrides.

## [0.4.5] - 2026-06-12

### Fixed

- Kept provider credential resolution from trusting the caller project's `.env` values while preserving merged project environment access through `$env`.

## [0.4.4] - 2026-06-10

- Version aligned with the 0.4.4 monorepo release; no functional changes in this package.
