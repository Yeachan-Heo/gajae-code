# Decision-model client

`packages/ai/src/decision-client.ts` provides one provider-neutral `DecisionClient` for
typed decision questions over shared evidence. It is groundwork only: no feature calls
it and no default behaviour or network traffic changes.

> **Opt-in and data egress.** Calling `DecisionClient.decide()` sends the evidence and
> question text to the selected provider. Callers must opt in explicitly, and should
> pass a `redact` callback when evidence may contain secrets. The callback is applied to
> every caller-supplied outbound string (model, evidence, question names and
> instructions, choice values and descriptions, score level labels and descriptions)
> before questions are split into batches or serialized.

## Usage

```ts
import { DecisionClient } from "@gajae-code/ai/decision-client";

const client = new DecisionClient({
	backend: "openai", // or "typesafe"
	authStorage, // existing AuthStorage; apiKey or OpenAI OPENAI_API_KEY also work
	credentialSessionId,
	redact: text => scrubSecrets(text),
});

const result = await client.decide({
	evidence: "The export button crashes in Safari.",
	questions: [
		{ type: "predicate", name: "is_bug", instructions: "Does this report a bug?" },
		{
			type: "choice",
			name: "department",
			instructions: "Which team should handle this?",
			choices: [
				{ value: "billing", description: "Payments and invoices." },
				{ value: "technical", description: "Product failures." },
			],
		},
		{
			type: "score",
			name: "severity",
			instructions: "How severe is this?",
			levels: ["low", "medium", "high"],
		},
	],
});

if (!result.ok) {
	// result.error.code is a typed DecisionErrorCode; messages never include response bodies or keys.
} else {
	// result.answers is in the original question order; result.usage is validated from the envelope.
}
```

## Backends and mapping

- **OpenAI Decisions** (`POST /v1/decisions`, default model `gpt-6-luna`): supports
  `predicate`, `choice` (string or boolean values), `score`, and `refusal` answers.
  Requests above 400 questions are split into batches of at most 400.
- **TypeSafe System One** (`POST /v1/systemone`, default model `jev-latest`): supports
  `predicate` as `noul`, `choice` with string values, and `score`. Boolean choice values
  and `refusal` answers are not supported and return an explicit error instead of being
  emulated. TypeSafe documents no question-count limit, only a 64K-token per-request and
  32K-token per-question context (262K with its opt-in long-context header, which this
  client does not send), so the client does not split TypeSafe requests; callers keep a
  request within those context budgets.

If any batch fails, the whole call fails; a partial answer set is never returned as
complete.

## Credentials, endpoints and limits

The client has no second credential store and adds no provider environment mapping or
endpoint setting. It uses an explicit `apiKey` or an existing `AuthStorage`-shaped
`authStorage` (which must expose both `getApiKey` and `captureOAuthCredential`). OpenAI
otherwise reuses the existing provider environment-key resolution (`OPENAI_API_KEY`),
and its base URL reuses `resolveOpenAIProviderBaseUrl` (`OPENAI_BASE_URL`). TypeSafe
uses an explicit `apiKey` or a key resolved through the supplied `authStorage`, plus an
explicit `baseUrl` or the `https://api.typesafe.ai` default. OAuth credentials are not
used: official OpenAI Decisions docs describe API-key authentication, and whether
ChatGPT/Codex OAuth credentials can call `/v1/decisions` is unverified, so the client
fails closed (`unsupported_credential`) whenever the credential resolution reports an
OAuth credential.

Each call enforces a timeout (default 15s) and caller `AbortSignal`, refuses redirects,
bounds the response body (default 1 MiB), and strictly validates the JSON envelope
(including the required `model` and `usage` fields), names, answer types, probabilities
(0–1) and score levels. Errors are typed and never include raw response bodies or API
keys.

Live endpoint calls are unverified; tests use local fake HTTP servers or in-process
fetch stubs only, with no live or paid API calls.

## Manual live check (opt-in)

This script is never run in tests or CI. It sends one harmless synthetic sample with
one predicate, one choice and one score question, resolves keys only from existing
provider environment variables or the existing `AuthStorage` credential database,
and reports a backend with no key as skipped. It prints typed answers, usage, latency
and typed error codes, never keys, headers or raw response bodies.

```sh
bun packages/ai/scripts/decision-client-live-check.ts
```

Optional flags select `--backend openai|typesafe|both` or an explicit `--base-url URL`
for local fake-server testing; keys are still resolved only through the existing
provider environment or credential store.
