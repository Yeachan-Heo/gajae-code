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

`ui.language` and the agent's reply language are separate: the agent answers in the language the user writes in, and `ui.language` plays no part in it. Long turns fill the context with English tool output, and models drift into English progress notes that the user then has to read. A top-level session therefore checks its own messages (`packages/coding-agent/src/session/response-language.ts`, wired in `agent-session.ts`). Sub-sessions answer their parent agent and are not checked.

- The check keeps no state of its own. Before each model call that follows a tool step, it reads the user's language from the conversation the model sees, so a resumed, switched or handed-off transcript, or one continued without new input, is judged by what it holds.
- The user's language comes from their own messages. Synthetic and agent-attributed messages never set it. Korean, Japanese and Chinese are tracked by script, with Japanese told apart by kana. Once the user has written Japanese, a kanji-only follow-up such as `修正希望` stays Japanese. A script counts when it has at least two letters and outweighs the Latin prose around it, so Korean quoted in an English question does not count. Once the user writes in a script, English terms or a pasted error line mixed into a later message do not change it.
- A compaction summary or handoff document stands in for the user messages it replaced: its `User language:` line or split-turn `## User Language` heading sets the language, and a pre-metadata summary without one falls back to its own/quoted script or earlier assistant replies in view. A branch summary is used only as a fallback when the destination branch itself has no language evidence, so rewinding from an abandoned branch does not override the destination branch's language.
- One Latin-only user message of three or more prose words does not change the language: it is as likely a pasted log as a request for English. Two in a row switch the user to a Latin-script language, and writing in the script again switches back.
- Text is judged on its prose after code, quotes, block quotes, Markdown links and images (label included), URLs and markup are removed. A message counts as English when it has at least three lowercase Latin prose words and no Hangul, kana or Han. Acronyms, identifiers and paths are not prose words. A message in another tracked script is not flagged.
- What is judged is what the user reads of the assistant message whose tool calls just ran: its text and the tool intents shown for those calls.
- A flagged message gets one `<system-reminder reason="response_language">` sent to the model before its next call in the same turn. The reminder names the language and says to keep a language the user asked for. Nothing is interrupted or retried, and tool results are left as the tools returned them.
- The reminder is request-scoped: it stays in the live context while the user's language is unchanged so the provider prompt prefix stays stable, is removed from live provider context if the user switches language, and is never written to the session file, `/dump`, exports, compaction input or handoff. If mid-run context maintenance rewrites history before the reminder reaches a provider request, the unsent reminder is reinserted for that request; only then does it count as delivered.
- At most one reminder goes out per user message. If the model keeps English after it, the next reminder waits for the user's next message in their script.
