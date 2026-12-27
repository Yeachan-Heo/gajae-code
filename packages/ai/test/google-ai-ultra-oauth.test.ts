import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
	createGoogleAiUltraOAuth,
	loginGoogleAiUltra,
	refreshGoogleAiUltraToken,
	type GoogleAiUltraCredentials as UltraCredentials,
} from "../src/utils/oauth/google-ai-ultra";

const signal = new AbortController().signal;
const googleAiUltraOAuth = createGoogleAiUltraOAuth({ clientId: "app-client", clientSecret: "app-secret" });
type ProofClaims = { jti: string; nonce?: string; iat: number };

async function credential(): Promise<UltraCredentials> {
	const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
	const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", privateKey);
	return {
		access: "old",
		refresh: "refresh-token",
		expires: 0,
		dpopKey: { kty: kty!, crv: crv!, x: x!, y: y!, d: d! },
	};
}

function proofClaims(init: RequestInit | undefined): ProofClaims {
	const proof = (init?.headers as Record<string, string>).DPoP;
	return JSON.parse(Buffer.from(proof.split(".")[1], "base64url").toString("utf8"));
}

function tokenError(error: string, headers: Record<string, string>): Response {
	return new Response(JSON.stringify({ error }), { status: 400, headers });
}

const TOKENS = JSON.stringify({ access_token: "new", expires_in: 3599 });
const restorers: Array<() => void> = [];
function mockFetch(implementation: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
	const mock = spyOn(globalThis, "fetch").mockImplementation(implementation as typeof fetch);
	restorers.push(() => mock.mockRestore());
	return mock;
}
afterEach(() => {
	for (const restore of restorers.splice(0)) restore();
});

async function loginWithPastedUrl(
	buildUrl: (redirectUri: string, state: string) => string,
	options?: { reauthorize?: boolean },
) {
	let authUrl = "";
	const client = { clientId: "app-client", clientSecret: "app-secret" };
	return loginGoogleAiUltra(
		{
			signal,
			onAuth: event => {
				authUrl = event.url;
			},
			onPrompt: async () => {
				const params = new URL(authUrl).searchParams;
				return buildUrl(params.get("redirect_uri")!, params.get("state")!);
			},
		},
		client,
		options,
	);
}

describe("Google AI Ultra plan sign-in with a pasted URL", () => {
	it("rejects a URL without the sign-in's state, before exchanging the code", async () => {
		const fetchMock = mockFetch(async () => new Response(TOKENS));
		await expect(loginWithPastedUrl(redirectUri => `${redirectUri}?code=4%2F0Aabc`)).rejects.toThrow(
			"Sign-in state mismatch",
		);
		await expect(
			loginWithPastedUrl(redirectUri => `${redirectUri}?code=4%2F0Aabc&state=someone-else`),
		).rejects.toThrow("Sign-in state mismatch");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("reports a declined consent as a canceled sign-in without exchanging anything", async () => {
		const fetchMock = mockFetch(async () => new Response(TOKENS));
		await expect(
			loginWithPastedUrl((redirectUri, state) => `${redirectUri}?state=${state}&error=access_denied`),
		).rejects.toThrow("Sign-in was canceled");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("exchanges the decoded code from a matching URL with the app's client", async () => {
		let sent = new URLSearchParams();
		mockFetch(async (_url, init) => {
			sent = new URLSearchParams(String(init?.body));
			return tokenError("invalid_grant", {});
		});
		await expect(
			loginWithPastedUrl((redirectUri, state) => `${redirectUri}?state=${state}&code=4%2F0Aabc`),
		).rejects.toThrow("Google sign-in failed: 400 invalid_grant");
		expect(sent.get("code")).toBe("4/0Aabc");
		expect(sent.get("client_id")).toBe("app-client");
		expect(sent.get("client_secret")).toBe("app-secret");
	});
});

describe("Google AI Ultra plan token refresh", () => {
	it("retries once with Google's time when the local clock is ahead", async () => {
		const serverDate = "Wed, 25 Nov 2026 12:00:00 GMT";
		const proofs: ProofClaims[] = [];
		const responses = [
			tokenError("invalid_dpop_proof", { date: serverDate }),
			new Response(TOKENS, { headers: { "dpop-nonce": "n1" } }),
		];
		mockFetch(async (_url, init) => {
			proofs.push(proofClaims(init));
			return responses.shift()!;
		});
		const next = (await googleAiUltraOAuth.refreshToken!(await credential())) as UltraCredentials;
		expect(proofs).toHaveLength(2);
		expect(proofs[1].iat).toBe(Date.parse(serverDate) / 1000);
		expect(proofs[1].jti).not.toBe(proofs[0].jti);
		expect(next.access).toBe("new");
		expect(next.dpopNonce).toBe("n1");
	});

	it("handles a nonce rejection and a clock rejection in one refresh", async () => {
		const serverDate = "Wed, 25 Nov 2026 12:00:00 GMT";
		const proofs: ProofClaims[] = [];
		const responses = [
			tokenError("use_dpop_nonce", { "dpop-nonce": "n1", date: serverDate }),
			tokenError("invalid_dpop_proof", { date: serverDate }),
			new Response(TOKENS),
		];
		mockFetch(async (_url, init) => {
			proofs.push(proofClaims(init));
			return responses.shift()!;
		});
		const next = await googleAiUltraOAuth.refreshToken!(await credential());
		expect(proofs.map(p => p.nonce)).toEqual([undefined, "n1", "n1"]);
		expect(proofs[2].iat).toBe(Date.parse(serverDate) / 1000);
		expect(next.access).toBe("new");
	});

	it("keeps the nonce that worked when the successful response sends none", async () => {
		const responses = [tokenError("use_dpop_nonce", { "dpop-nonce": "n2" }), new Response(TOKENS)];
		mockFetch(async () => responses.shift()!);
		const current: UltraCredentials = { ...(await credential()), dpopNonce: "n1" };
		const next = (await googleAiUltraOAuth.refreshToken!(current)) as UltraCredentials;
		expect(next.dpopNonce).toBe("n2");
	});

	it.each(["invalid_grant", "unauthorized_client"])("asks to sign in again on %s", async error => {
		mockFetch(async () => tokenError(error, {}));
		await expect(googleAiUltraOAuth.refreshToken!(await credential())).rejects.toThrow(
			"Run /login to sign in again.",
		);
	});

	it("gives up after one clock retry", async () => {
		const serverDate = "Wed, 25 Nov 2026 12:00:00 GMT";
		let calls = 0;
		mockFetch(async () => {
			calls++;
			return tokenError("invalid_dpop_proof", { date: serverDate });
		});
		await expect(googleAiUltraOAuth.refreshToken!(await credential())).rejects.toThrow(
			"Google token refresh failed: 400 invalid_dpop_proof",
		);
		expect(calls).toBe(2);
	});
});

describe("Google AI Ultra plan reauthorization with new DPoP key", () => {
	it("includes prompt=consent when reauthorize option is set", async () => {
		let capturedNonce = "";
		const client = { clientId: "app-client", clientSecret: "app-secret" };

		mockFetch(async () => {
			const idTokenData = {
				iss: "https://accounts.google.com",
				aud: "app-client",
				exp: Math.floor(Date.now() / 1000) + 3600,
				nonce: capturedNonce,
				sub: "user-123",
				email: "user@example.com",
			};
			const idToken = Buffer.from(JSON.stringify(idTokenData)).toString("base64url");
			const fullIdToken = `header.${idToken}.sig`;

			return new Response(
				JSON.stringify({
					access_token: "new-access",
					refresh_token: "new-refresh",
					expires_in: 3599,
					scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
					id_token: fullIdToken,
				}),
			);
		});

		let authUrl = "";
		let hasConsent = false;

		await loginGoogleAiUltra(
			{
				signal,
				onAuth: event => {
					authUrl = event.url;
					capturedNonce = new URL(authUrl).searchParams.get("nonce") || "";
					hasConsent = new URL(authUrl).searchParams.get("prompt") === "consent";
				},
				onPrompt: async () => {
					const params = new URL(authUrl).searchParams;
					return `${params.get("redirect_uri")}?state=${params.get("state")}&code=4%2F0Aabc`;
				},
			},
			client,
			{ reauthorize: true },
		);

		expect(hasConsent).toBe(true);
	});
});

describe("Google AI Ultra plan identity from ID token", () => {
	it("returns email and accountId from validated ID token claims", async () => {
		let capturedNonce = "";

		mockFetch(async (_url, _init) => {
			// Return token response with the nonce that will be captured from onAuth
			const idTokenData = {
				iss: "https://accounts.google.com",
				aud: "app-client",
				exp: Math.floor(Date.now() / 1000) + 3600,
				nonce: capturedNonce,
				sub: "google-user-id-123",
				email: "testuser@gmail.com",
			};
			const idToken = Buffer.from(JSON.stringify(idTokenData)).toString("base64url");
			const fullIdToken = `header.${idToken}.sig`;

			return new Response(
				JSON.stringify({
					access_token: "new-access",
					refresh_token: "new-refresh",
					expires_in: 3599,
					scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
					id_token: fullIdToken,
				}),
			);
		});

		let authUrl = "";
		const credentials = (await googleAiUltraOAuth.login({
			signal,
			onAuth: event => {
				authUrl = event.url;
				capturedNonce = new URL(authUrl).searchParams.get("nonce") || "";
			},
			onPrompt: async () => {
				const params = new URL(authUrl).searchParams;
				return `${params.get("redirect_uri")}?state=${params.get("state")}&code=4%2F0Aabc`;
			},
		})) as UltraCredentials;

		expect(credentials.email).toBe("testuser@gmail.com");
		expect(credentials.accountId).toBe("google-user-id-123");
	});
});

describe("Google AI Ultra default oh-my-pi OAuth client", () => {
	const prevClientId = process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
	const prevClientSecret = process.env.GOOGLE_AI_ULTRA_SECRET;

	afterEach(() => {
		if (prevClientId === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
		else process.env.GOOGLE_AI_ULTRA_CLIENT_ID = prevClientId;
		if (prevClientSecret === undefined) delete process.env.GOOGLE_AI_ULTRA_SECRET;
		else process.env.GOOGLE_AI_ULTRA_SECRET = prevClientSecret;
	});

	it("uses the built-in oh-my-pi Desktop OAuth client when env overrides are absent", async () => {
		delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
		delete process.env.GOOGLE_AI_ULTRA_SECRET;
		let sent = new URLSearchParams();
		mockFetch(async (_url, init) => {
			sent = new URLSearchParams(String(init?.body));
			return new Response(TOKENS);
		});
		const next = await refreshGoogleAiUltraToken(await credential());
		expect(next.access).toBe("new");
		expect(sent.get("client_id")).toMatch(/^194450317564-[a-z0-9]+\.apps\.googleusercontent\.com$/);
		expect(sent.get("client_secret")).toMatch(/^GOCSPX-/);
	});

	it("allows overriding the built-in client via GOOGLE_AI_ULTRA_CLIENT_ID and GOOGLE_AI_ULTRA_SECRET", async () => {
		process.env.GOOGLE_AI_ULTRA_CLIENT_ID = "override-client";
		process.env.GOOGLE_AI_ULTRA_SECRET = "override-secret";
		let sent = new URLSearchParams();
		mockFetch(async (_url, init) => {
			sent = new URLSearchParams(String(init?.body));
			return new Response(TOKENS);
		});
		await refreshGoogleAiUltraToken(await credential());
		expect(sent.get("client_id")).toBe("override-client");
		expect(sent.get("client_secret")).toBe("override-secret");
	});

	it("rejects partial env overrides where only one variable is set", async () => {
		process.env.GOOGLE_AI_ULTRA_CLIENT_ID = "only-id";
		delete process.env.GOOGLE_AI_ULTRA_SECRET;
		await expect(refreshGoogleAiUltraToken(await credential())).rejects.toThrow(
			"GOOGLE_AI_ULTRA_CLIENT_ID and GOOGLE_AI_ULTRA_SECRET must both be set",
		);
	});
});
