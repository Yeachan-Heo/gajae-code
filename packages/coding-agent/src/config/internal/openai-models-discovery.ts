import { fetchDiscovery } from "@gajae-code/ai/utils/loopback-transport";

const DISCOVERY_REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const MAX_DISCOVERY_REDIRECTS = 10;

const OPENAI_COMPATIBLE_ENDPOINT_TYPES: ReadonlySet<string> = new Set([
	"openai",
	"chat",
	"chat-completions",
	"openai-completions",
	"openai-response",
	"openai-responses",
]);

const ANTHROPIC_COMPATIBLE_ENDPOINT_TYPES: ReadonlySet<string> = new Set(["anthropic", "anthropic-messages"]);

const CHAT_COMPATIBLE_ENDPOINT_TYPES: ReadonlySet<string> = new Set([
	...OPENAI_COMPATIBLE_ENDPOINT_TYPES,
	// Anthropic Messages is a chat route too: mixed gateways can advertise a
	// route-specific Claude row with only the Anthropic endpoint enabled, and
	// discovery routing resolves that row to anthropic-messages downstream.
	...ANTHROPIC_COMPATIBLE_ENDPOINT_TYPES,
]);

function cancelDiscoveryResponseBody(response: Response): void {
	if (!response.body) return;
	void response.body.cancel().catch(() => undefined);
}

/**
 * Admit an OpenAI `/v1/models` catalog row based on `supported_endpoint_types`
 * when advertised by mixed gateways (e.g. OneAPI / NewAPI).
 *
 * Rows without `supported_endpoint_types` or with an empty array remain admitted
 * so standard OpenAI-compatible catalogs keep existing behavior unchanged.
 * Non-empty arrays must include at least one chat-compatible endpoint token,
 * excluding media, rerank, and embedding-only rows.
 */
export function admitsDiscoveredEndpointTypes(item: Record<string, unknown>): boolean {
	const types = advertisedEndpointTypes(item);
	if (types === undefined) return true;
	return types.some(entry => CHAT_COMPATIBLE_ENDPOINT_TYPES.has(entry));
}

function advertisedEndpointTypes(item: { supported_endpoint_types?: unknown }): string[] | undefined {
	const raw = item.supported_endpoint_types;
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	return raw
		.filter((entry): entry is string => typeof entry === "string")
		.map(entry => entry.trim().toLowerCase())
		.filter(Boolean);
}

/**
 * True when a catalog row advertises only Anthropic chat endpoints and no
 * OpenAI-compatible chat endpoint, so routing it through OpenAI Completions
 * would contradict the advertised capability list.
 */
export function advertisedEndpointTypesRequireAnthropic(item: { supported_endpoint_types?: unknown }): boolean {
	const types = advertisedEndpointTypes(item);
	if (types === undefined || types.length === 0) return false;
	return (
		!types.some(entry => OPENAI_COMPATIBLE_ENDPOINT_TYPES.has(entry)) &&
		types.some(entry => ANTHROPIC_COMPATIBLE_ENDPOINT_TYPES.has(entry))
	);
}

/**
 * Fetch an OpenAI-compatible `/models` catalog while following only same-origin
 * HTTP redirects.
 *
 * Ambient `fetch` follows cross-origin and scheme-downgrade redirects by default,
 * which can forward custom credential headers or downgrade an HTTPS probe to
 * plaintext HTTP. Using `redirect: "manual"` preserves legitimate same-origin
 * path rewrites while failing closed before a cross-origin request is sent.
 */
export async function fetchOpenAIModelsDiscovery(input: string | URL, init: RequestInit = {}): Promise<Response> {
	let currentUrl = input instanceof URL ? new URL(input.toString()) : new URL(input);
	const initialOrigin = currentUrl.origin;
	let requestTarget: string | URL = input;

	for (let redirectCount = 0; ; redirectCount++) {
		const response = await fetchDiscovery(requestTarget, {
			...init,
			redirect: "manual",
		});
		if (!DISCOVERY_REDIRECT_STATUSES.has(response.status)) return response;

		const location = response.headers.get("location");
		if (!location) return response;

		if (redirectCount >= MAX_DISCOVERY_REDIRECTS) {
			cancelDiscoveryResponseBody(response);
			throw new Error("redirect limit exceeded");
		}

		let nextUrl: URL;
		try {
			nextUrl = new URL(location, currentUrl);
		} catch {
			cancelDiscoveryResponseBody(response);
			throw new Error("invalid redirect location");
		}

		if (nextUrl.origin !== initialOrigin) {
			cancelDiscoveryResponseBody(response);
			throw new Error("cross-origin redirects are not allowed");
		}

		cancelDiscoveryResponseBody(response);
		currentUrl = nextUrl;
		requestTarget = nextUrl;
	}
}
