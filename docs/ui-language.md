# UI language

Human-facing interactive chrome can render in English, Korean, Simplified Chinese, or Japanese. Canonical persisted values are `en`, `ko`, `zh`, and `ja`. Commands, flags, environment variables, JSON, and other protocol output stay in English.

Primary implementation: `packages/coding-agent/src/modes/ui-language.ts`. Setting: `ui.language` in `packages/coding-agent/src/config/settings-schema.ts` (global-only; workspace config and runtime overrides cannot change it).

## Interactive switching (`/language`)

- `/language` with no arguments reports the current language and the available codes.
- `/language <value>` persists `ui.language` and confirms in the selected language. Accepted spellings:
  - canonical codes: `en`, `ko`, `zh`, `ja`
  - locale tags whose language subtag is one of those codes: `en-US`, `ko-KR`, `zh-CN`, `ja-JP`
  - English names: `english`, `korean`, `chinese`, `japanese`
  - endonyms: `한국어`, `中文`, `简体中文`, `日本語`
  - common aliases: `eng`, `kr`, `kor`, `zh`, `jp`, `jpn`
- An unsupported value (`fr`, …) is rejected with the available list and changes nothing.
- Durable-config failures use the same `config.yml` repair guidance as `/theme`.
- `/language` is TUI-only (visual/local). It is not an SDK control seam.

The settings Appearance tab exposes the same `en` / `ko` / `zh` / `ja` selector.

`GJC_UI_LANGUAGE` is an optional session-only first-use onboarding preference. It accepts the same codes and locale tags, bypasses the first-use picker, and falls back to English without prompting when invalid. It does not change later interactive chrome; use `gjc config set ui.language <code>` or Settings for a durable preference.

## Onboarding detection

An explicit `ui.language` selection pins onboarding copy to the selected supported language. The remaining catalog entries are display-only for onboarding and are not added to the persisted `ui.language` enum.

Detection rules:

- An explicit `ui.language` selection outranks messages and locale.
- Latin function words match on token boundaries, never substrings.
- Korean / Japanese / Chinese are scored by script ranges. Japanese kana claims mixed kanji so Chinese does not win on han characters alone; a Hangul claimant needs at least two characters before it can claim mixed han text, so one stray Hangul glyph (or an equal lone Hangul/kana pair) does not erase dominant han evidence. A lone kana still claims mixed kanji as Japanese.
- Script counts and word hits share one ranking. A language needs at least two matches and must beat the runner-up outright; ties fall back to the OS locale, then English.

## Response-language reminder

`ui.language` and the agent's reply language are separate: the agent answers in the language the user writes in. Long turns fill the context with English tool output, and models drift into English progress notes that the user then has to read. A top-level session therefore checks its own replies (`packages/coding-agent/src/session/response-language.ts`, wired in `agent-session.ts`). Sub-sessions answer their parent agent and are not checked.

- The user's language is learned from their own messages only. Synthetic and agent-attributed messages never set it. Korean, Japanese and Chinese are tracked by script, with Japanese told apart by kana. A script counts when it has at least two letters and outweighs the Latin prose around it, so Korean quoted in an English question does not count. When the script matches `ui.language`, it counts on sight.
- A Latin-only user message of six or more prose words switches the user to a Latin-script language and turns the check off. When `ui.language` names the current script, such a message is treated as a paste (a log line, an error) and does not count.
- A reply is judged on its prose after code, quotes, block quotes, links and markup are removed. It counts as English when it has at least three lowercase Latin prose words and no Hangul, kana or Han. Acronyms, identifiers and paths are not prose words. A reply in another tracked script is not flagged.
- A flagged message that called tools gets one `<system-reminder reason="response_language">` appended to the result of its first tool call that completes. The reminder names the language and says to keep a language the user asked for. Results framed as untrusted content (`debug`, `bisect`) and aborted calls are skipped, so a sibling call can carry the reminder. Nothing is interrupted or retried.
- If the reply after a reminder is still English, the user asked for it: no more reminders until a reply is in the user's script again or the user switches script. Starting another session resets the check.
- A final answer has no tool result to carry a reminder. It updates that state only, so a session that drifted back to the user's language is checked again.
