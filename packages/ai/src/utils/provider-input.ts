/**
 * Pure, browser-safe provider input rules shared by the SDK and the desktop app:
 * custom provider id grammar, endpoint URL suffix/credential checks, and loopback
 * host classification. This module must not import anything from `node:*`.
 *
 * Hostname classification targets URL-normalized hostnames (`new URL(...).hostname`):
 * the URL parser has already canonicalized IPv4 and IPv6 literals (for example
 * `::ffff:127.0.0.1` becomes `::ffff:7f00:1`). The pure checks still accept the
 * same bracketed, mixed-case and trailing-root-dot forms the browser URL hostname
 * string may carry. `loopback-transport.ts` additionally gates non-normalized
 * input through Node's `net.isIP` so Node transport semantics are never widened.
 */

/** The provider id grammar `provider.custom.add` accepts for compatible endpoints. */
export const CUSTOM_PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * The part of an address the SDK refuses in an endpoint: a query (`?…`) or a fragment (`#…`), checked
 * in that order on the raw text, so an empty `?` or `#` counts too.
 */
export function urlSuffix(value: string): "query" | "fragment" | undefined {
	if (value.includes("?")) return "query";
	if (value.includes("#")) return "fragment";
	return undefined;
}

/** An http(s) address without credentials, as an endpoint field or custom provider takes it. */
export function validEndpointUrl(value: string | URL): boolean {
	try {
		const url = typeof value === "string" ? new URL(value.trim()) : value;
		return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
	} catch {
		return false;
	}
}

/** Lowercased host without URL-parser brackets or a trailing root dot. */
function normalizedHost(hostname: string): string {
	return hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
}

/**
 * A canonical dotted-quad in 127.0.0.0/8. Each octet rejects leading zeros, matching
 * Node's `net.isIP` acceptance (so `127.00.0.1` is not loopback; the URL parser would
 * already have normalized such input to `127.0.0.1` for URL hostnames).
 */
const IPV4_LOOPBACK = /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** The eight groups of an IPv6 address in the URL parser's hex form (at most one `::`), else undefined. */
function ipv6Hextets(host: string): number[] | undefined {
	const halves = host.split("::");
	if (halves.length > 2) return undefined;
	const side = (text: string): number[] | undefined => {
		if (!text) return [];
		const parts = text.split(":");
		return parts.every(part => /^[0-9a-f]{1,4}$/.test(part))
			? parts.map(part => Number.parseInt(part, 16))
			: undefined;
	};
	const left = side(halves[0]!);
	if (!left) return undefined;
	if (halves.length === 1) return left.length === 8 ? left : undefined;
	const right = side(halves[1]!);
	if (!right || left.length + right.length > 7) return undefined;
	return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * A host name that addresses this computer as a loopback literal: `localhost`, `127.x.x.x`,
 * `::1` and IPv4-mapped `127.x.x.x` (the URL parser's hex form `::ffff:7f00:1`). Brackets and
 * a trailing root dot are ignored.
 *
 * Matches the Node transport's `isLoopbackHost` for URL-normalized input and canonical
 * literals: IPv6 with a zone id or embedded dotted IPv4 is rejected, as the URL parser
 * never emits those forms.
 */
export function isLoopbackUrlHostname(hostname: string): boolean {
	const host = normalizedHost(hostname);
	if (host === "localhost") return true;
	if (IPV4_LOOPBACK.test(host)) return true;
	const hextets = ipv6Hextets(host);
	if (!hextets) return false;
	// `::1`, or an IPv4-mapped 127.0.0.0/8 address (`::ffff:127.0.0.1` parses as `::ffff:7f00:1`).
	const zeros = (count: number) => hextets.slice(0, count).every(part => part === 0);
	return (zeros(7) && hextets[7] === 1) || (zeros(5) && hextets[5] === 0xffff && hextets[6]! >> 8 === 0x7f);
}

/**
 * Direct-loopback hosts: loopback literals plus `*.localhost` names (RFC 6761; trailing root dot
 * allowed). The Node transport treats a `*.localhost` name as a routing hint only: its DNS answer
 * and connected peer must still be loopback.
 */
export function isDirectLoopbackUrlHostname(hostname: string): boolean {
	return isLoopbackUrlHostname(hostname) || isLocalhostSubdomain(hostname);
}

export function isLocalhostSubdomain(hostname: string): boolean {
	return normalizedHost(hostname).endsWith(".localhost");
}
