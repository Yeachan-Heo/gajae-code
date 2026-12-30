import { describe, expect, test } from "bun:test";
import {
	isDirectLoopbackEndpointUrl,
	isDirectLoopbackHost as transportDirectLoopbackHost,
	isLoopbackHost as transportLoopbackHost,
} from "../src/utils/loopback-transport";
import {
	CUSTOM_PROVIDER_ID,
	isDirectLoopbackUrlHostname,
	isLoopbackUrlHostname,
	urlSuffix,
	validEndpointUrl,
} from "../src/utils/provider-input";

const LOOPBACK_HOSTS = [
	"localhost",
	"LOCALHOST.",
	"[::1]",
	"::1",
	"127.0.0.1",
	"127.1.2.3",
	"127.255.255.255",
	"::ffff:7f00:1",
	"[::ffff:7f00:1]",
	"0:0:0:0:0:0:0:1",
	new URL("http://[::ffff:127.0.0.1]:8080").hostname,
	new URL("http://[::ffff:127.9.8.7]").hostname,
	new URL("http://[0:0:0:0:0:0:0:1]").hostname,
] as const;

const NON_LOOPBACK_HOSTS = [
	"localhost.example.com",
	"128.0.0.1",
	"192.168.1.10",
	"127.0.0.256",
	"127.00.0.1",
	"[::2]",
	"::ffff:a00:1",
	"::ffff:127.0.0.1",
	"fe80::1%lo0",
	"example",
] as const;

describe("provider input rules", () => {
	test("classifies loopback hosts and binds pure checks to URL-normalized input", () => {
		for (const host of LOOPBACK_HOSTS) {
			expect(isLoopbackUrlHostname(host)).toBe(true);
			expect(isDirectLoopbackUrlHostname(host)).toBe(true);
		}
		for (const host of NON_LOOPBACK_HOSTS) {
			expect(isLoopbackUrlHostname(host)).toBe(false);
			expect(isDirectLoopbackUrlHostname(host)).toBe(false);
		}
		// `*.localhost` is a direct-transport routing hint, not a loopback literal.
		expect(isLoopbackUrlHostname("ollama.localhost")).toBe(false);
		expect(isDirectLoopbackUrlHostname("ollama.localhost")).toBe(true);
		expect(isDirectLoopbackUrlHostname("[::1]")).toBe(true);
		expect(isDirectLoopbackUrlHostname("a.b.localhost.")).toBe(true);
		// The URL parser canonicalizes the bracketed IPv4-mapped literal before classification.
		expect(isLoopbackUrlHostname(new URL("http://[::ffff:127.0.0.1]").hostname)).toBe(true);
	});

	test("preserves the Node transport's exact host classification", () => {
		for (const host of [...LOOPBACK_HOSTS, ...NON_LOOPBACK_HOSTS, "a.b.localhost.", "127.000.0.1"]) {
			expect(transportLoopbackHost(host)).toBe(isLoopbackUrlHostname(host));
			expect(transportDirectLoopbackHost(host)).toBe(isDirectLoopbackUrlHostname(host));
		}
		// Node's `net.isIP` gate rejects leading-zero octets; neither layer widens them.
		expect(isLoopbackUrlHostname("127.00.0.1")).toBe(false);
		expect(transportLoopbackHost("127.00.0.1")).toBe(false);
		// The raw dotted IPv4-mapped form is not URL-normalized; both layers reject it.
		expect(isLoopbackUrlHostname("::ffff:127.0.0.1")).toBe(false);
		expect(transportLoopbackHost("::ffff:127.0.0.1")).toBe(false);
	});

	test("classifies direct-loopback endpoint URLs", () => {
		for (const url of [
			"https://localhost:1234/v1",
			"http://127.0.0.1:11434",
			"http://[::1]:8080/v1",
			"http://ollama.localhost:11434/v1",
		]) {
			expect(isDirectLoopbackEndpointUrl(url)).toBe(true);
			expect(isDirectLoopbackEndpointUrl(new URL(url))).toBe(true);
		}
		for (const url of [
			"ftp://localhost/v1",
			"https://localhost.example.com/v1",
			"https://127.0.0.2.example.com/v1",
			"not a url",
		]) {
			expect(isDirectLoopbackEndpointUrl(url)).toBe(false);
		}
	});

	test("shares the custom provider id grammar", () => {
		for (const id of ["a", "qa2", "team.dev", "team_dev", "team-dev", "a".repeat(64)]) {
			expect(CUSTOM_PROVIDER_ID.test(id)).toBe(true);
		}
		for (const id of ["", "A", "-team", ".team", "_team", "team dev", "a".repeat(65), "한국어"]) {
			expect(CUSTOM_PROVIDER_ID.test(id)).toBe(false);
		}
	});

	test("names the query or fragment suffix in raw input order", () => {
		expect(urlSuffix("https://llm.example.com/v1?tenant=a")).toBe("query");
		expect(urlSuffix("https://llm.example.com/v1?")).toBe("query");
		expect(urlSuffix("https://llm.example.com/v1#models")).toBe("fragment");
		expect(urlSuffix("https://llm.example.com/v1#")).toBe("fragment");
		expect(urlSuffix("https://llm.example.com/v1?x=1#frag")).toBe("query");
		expect(urlSuffix("https://llm.example.com/v1#frag?x=1")).toBe("query");
		expect(urlSuffix("https://llm.example.com/v1")).toBeUndefined();
	});

	test("accepts only credential-free http(s) endpoint addresses", () => {
		for (const url of ["https://llm.example.com/v1", "http://127.0.0.1:11434", "  https://llm.example.com/v1  "]) {
			expect(validEndpointUrl(url)).toBe(true);
		}
		for (const url of [
			"llm.example.com",
			"ftp://x.example",
			"https://user:pw@x.example",
			"https://user@x.example",
			"",
		]) {
			expect(validEndpointUrl(url)).toBe(false);
		}
	});
});
