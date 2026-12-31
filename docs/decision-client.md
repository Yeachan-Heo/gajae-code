# Decision-model client

`packages/ai/src/decision-client.ts` provides one provider-neutral `DecisionClient` for
typed decision questions over shared evidence. It is groundwork only: no feature calls
it and no default behaviour or network traffic changes.

> **Opt-in and data egress.** Calling `DecisionClient.decide()` sends the evidence and
> question text to the selected provider. Callers must opt in explicitly, and should
> pass a `redact` callback when evidence may contain secrets. The callback is applied to
> every caller-supplied outbound string (model, evidence text, every JSON evidence string
> value and object key, question names and instructions, choice values and descriptions,
> score level labels and descriptions) before questions are split into batches or
> serialized.

## Usage

```ts
import { DecisionClient } from "@gajae-code/ai/decision-client";

const client = new DecisionClient({
	backend: "opengateway", // or "openai", "typesafe"
	authStorage, // existing AuthStorage; apiKey or provider env resolution also work
	credentialSessionId,
	redact: text => scrubSecrets(text),
});

const result = await client.decide({
	evidence: { input: "The export button crashes in Safari.", browser: "Safari" },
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
	// result.answers is in the original question order; result.usage is summed across batches.
}
```

## Compatibility table

Only external live calls count as "Live-tested"; this repository's tests use local fake
servers or in-process fetch stubs.

| Backend | Endpoint | Request format | Question limit | Default model | Credential type | Live-tested |
| --- | --- | --- | --- | --- | --- | --- |
| OpenAI Decisions | `POST https://api.openai.com/v1/decisions` (or explicit `baseUrl` / captured `OPENAI_BASE_URL` routing) | OpenAI Decisions: `input`, array `questions` | 400 on `api.openai.com`; 64 default for custom OpenAI-compatible base URLs (caller may lower, or set an asserted 1–400 limit on custom endpoints) | `gpt-6-luna` | OpenAI API key: explicit `apiKey`, `AuthStorage` provider `openai`, or `OPENAI_API_KEY`; OAuth rejected | No |
| OpenGateway | `POST https://apis.opengateway.ai/v1/decisions` (or captured `OPENGATEWAY_BASE_URL` / explicit `baseUrl`) | System One: `state`, object `questions`, `noul` | 64 by default; caller may lower via `maxQuestionsPerRequest` | `sionic-ai/decider-4b` (override with `model`) | OpenGateway API key: explicit `apiKey`, `AuthStorage` provider `opengateway`, or `OPENGATEWAY_API_KEY`; OAuth rejected | Yes — `@snowykr` live-tested this System One backend at `05e07504343a1045f7d6451354ceb4ab46469112` with `sionic-ai/decider-4b`: 3 question types; 64, 65, and 129 questions; object and array evidence; redaction |
| TypeSafe System One | `POST https://api.typesafe.ai/v1/systemone` (or explicit `baseUrl`) | System One: `state`, object `questions`, `noul` | No documented question-count limit (64K/32K token context limits only); no batching unless `maxQuestionsPerRequest` is set | `jev-latest` | TypeSafe API key: explicit `apiKey` or `AuthStorage` provider `typesafe`; no provider environment mapping; OAuth rejected | No |

## Backends and mapping

- **OpenAI Decisions** (`POST /v1/decisions`, default model `gpt-6-luna`): supports
  `predicate`, `choice` (string or boolean values), `score`, and per-question `refusal`
  answers. Choice criteria are sent as an array of `{ value, description? }`; score
  criteria are sent as an array of `{ label, description? }`. Score probabilities are
  returned as an array with level labels. Usage includes `total_tokens` and optional
  cached input token details (`cachedInputTokens`); other usage details such as
  reasoning tokens are ignored. Requests above 400 questions are split into batches.
- **OpenGateway** (`POST /v1/decisions`, System One format, default model
  `sionic-ai/decider-4b`): reuses the existing OpenGateway provider id (`opengateway`),
  default base URL (`https://apis.opengateway.ai/v1`), captured `OPENGATEWAY_BASE_URL`
  routing and existing credential resolution; it does not add a second credential store
  or require callers to rewrite paths. It sends
  `predicate` as `noul`, `choice` with a criteria object mapping option names to
  descriptions or `null`, and `score` with a string criteria array (if both a level label
  and description are supplied, the criterion is `${label}: ${description}`). Answers are
  returned in an object keyed by question name; choice/score probabilities are objects,
  score answers include a string-valued `legend` object keyed by level index and
  `confidence`, and usage includes
  `input_tokens`, `output_tokens`, and `total_tokens`. Boolean choice values and
  `refusal` answers are unsupported and fail explicitly rather than being emulated.
  Requests above 64 questions are split into batches.
- **TypeSafe System One** (`POST /v1/systemone`, default model `jev-latest`): supports
  `predicate` as `noul`, `choice` with string values, and `score`. Choice criteria are an
  object mapping option names to descriptions or `null`; score criteria preserve
  structured `{ label, description }` levels (or plain strings). Answers are keyed by
  question name; score answers include a structured `legend` matching the requested
  levels, and usage has only `input_tokens` and `output_tokens` (any extra fields are
  ignored). Boolean choice values and `refusal` answers are not supported and return an
  explicit error instead of being emulated. TypeSafe documents no question-count limit,
  only a 64K-token per-request and 32K-token per-question context (262K with its opt-in
  long-context header, which this client does not send), so the client does not split
  TypeSafe requests unless `maxQuestionsPerRequest` is set; callers keep a request within
  those context budgets.

Additional response fields beyond the fields each service documents (for example
OpenGateway's `debug` or future envelope/answer/usage fields) are ignored and do not
break valid answers. Error envelopes differ by service (OpenAI/OpenGateway `error`,
TypeSafe `detail` or a validation `detail` array); the client returns typed HTTP/auth
errors without including raw response bodies.

If any batch fails, the whole call fails; a partial answer set is never returned as
complete. Batches preserve original question order and aggregate usage. If two batches
return different `model` names, the call fails explicitly with `model_mismatch`. A 400
or any other unsuccessful HTTP response is never retried blindly: the first failed batch
ends the call.

## JSON evidence and redaction

`DecisionRequest.evidence` accepts a plain string, a JSON object, or a JSON array. JSON
evidence is validated as JSON (finite numbers, no `undefined`, functions, symbols,
non-plain objects, sparse arrays or cycles; top-level values must be an object or array)
and rejected with `invalid_request` before any request when invalid. OpenAI receives JSON
evidence as a user message `input_json` content part in `input`; its schema accepts a
JSON object or an array of objects, so an OpenAI top-level array must contain objects.
OpenGateway and TypeSafe receive it as `state` and accept any JSON array.
Redaction is applied recursively to every string value and every object key before
serialization; if two object keys redact to the same key, or the callback throws/returns
a non-string, the call fails with `redaction_failed` before any request. The caller's
original evidence object is not mutated.

## Credentials, endpoints and limits

The client has no second credential store and adds no provider environment mapping or
endpoint setting. It uses an explicit `apiKey` or an existing `AuthStorage`-shaped
`authStorage` (which must expose both `getApiKey` and `captureOAuthCredential`). OpenAI
otherwise reuses the existing provider environment-key resolution (`OPENAI_API_KEY`),
and its base URL reuses `resolveOpenAIProviderBaseUrl` (`OPENAI_BASE_URL`). OpenGateway
reuses the existing `opengateway` provider id, `OPENGATEWAY_API_KEY` resolution,
default base URL and `resolveOpenGatewayProviderBaseUrl` (`OPENGATEWAY_BASE_URL`
captured routing or explicit `baseUrl`; a provider `baseUrl` from models config should
be passed explicitly as `baseUrl`). TypeSafe uses an explicit `apiKey` or a key resolved
through the supplied `authStorage`, plus an explicit `baseUrl` or the
`https://api.typesafe.ai` default. OAuth credentials are not used: official OpenAI
Decisions docs describe API-key authentication, and whether ChatGPT/Codex OAuth
credentials can call `/v1/decisions` is unverified, so the client fails closed
(`unsupported_credential`) whenever the credential resolution reports an OAuth credential.

`maxQuestionsPerRequest` defaults by endpoint: 400 for OpenAI's default `api.openai.com`
endpoint, 64 for OpenGateway, no limit for TypeSafe, and 64 for unknown custom
OpenAI-compatible base URLs (both explicit custom OpenAI base URLs and unknown endpoints). The conservative 64-question default for unknown custom endpoints avoids
silently assuming a larger limit that would turn a valid large call into an HTTP 400.
Callers may lower it; for an unknown custom endpoint they may also set it to a known
limit up to 400. Values above OpenAI's 400 or OpenGateway's 64 maximum, or invalid values
(zero, negative, non-integer), fail configuration with `invalid_configuration`.

Each call enforces a timeout (default 15s) and caller `AbortSignal`, refuses redirects,
bounds the response body (default 1 MiB), and strictly validates the JSON envelope
(including the required `model` and service-specific `usage` fields), names, answer
types, probabilities (0–1) and score levels. Errors are typed and never include raw
response bodies or API keys.

All repository tests use local fake HTTP servers or in-process fetch stubs only, with no
live or paid API calls. The OpenGateway System One backend was live-tested by `@snowykr`
at `05e07504343a1045f7d6451354ceb4ab46469112` as recorded above; the official OpenAI and
TypeSafe endpoints were not tested live, and live transport failures were not exercised.

## Manual live check (opt-in)

This script is never run against live endpoints in tests or CI; repository tests invoke
it only with a local fake server. It sends one harmless synthetic sample with one
predicate, one choice and one score question, resolves keys only from existing provider
environment variables or the existing `AuthStorage` credential database, and reports a
backend with no key as skipped. It prints typed answers, usage, latency and typed error
codes, never keys, headers or raw response bodies.

```sh
bun packages/ai/scripts/decision-client-live-check.ts [--backend openai|typesafe|opengateway|all] [--model MODEL] [--base-url URL]
```

`--backend` defaults to `all` (OpenAI, TypeSafe, OpenGateway in that order), and
`--model` overrides the model for the selected backend(s). `--base-url URL` is for
explicit endpoint or local fake-server testing; keys are still resolved only through the
existing provider environment or credential store.
