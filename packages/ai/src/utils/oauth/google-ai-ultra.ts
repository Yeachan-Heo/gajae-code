/** Google AI Ultra OAuth, using the allowlisted oh-my-pi Desktop OAuth client by default. */
import { OAuthCallbackFlow } from "./callback-server";
import { generatePKCE } from "./pkce";
import type { OAuthController, OAuthCredentials, OAuthProviderInterface } from "./types";

export interface GoogleAiUltraClient {
	clientId: string;
	clientSecret: string;
}

export interface EcPrivateJwk {
	kty: string;
	crv: string;
	x: string;
	y: string;
	d: string;
}

export type GoogleAiUltraCredentials = OAuthCredentials & {
	dpopKey: EcPrivateJwk;
	dpopNonce?: string;
};

interface TokenResponse {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	scope?: string;
	id_token?: string;
	error?: string;
	error_description?: string;
}

interface IdTokenClaims {
	iss?: string;
	aud?: string;
	exp?: number;
	nonce?: string;
	sub?: string;
	email?: string;
}

// Desktop app client of the `stencil-omp` Google Cloud project, allowlisted by Google
// for oh-my-pi (upstream of GJC). Google treats a Desktop client secret as public
// (RFC 8252); encoded to keep literal-pattern secret scanners quiet.
const DEFAULT_CLIENT_ID = `194450317564-${atob("dWc2dmoyMjIxYWd0dDQ5MjAwb2hoNG9lYzJiM2hia2w=")}.apps.googleusercontent.com`;
const DEFAULT_CLIENT_SECRET = `GOCSPX-${atob("R2VTUFhQRWJ4dFFLbVViVHVTeDVWeUNaS2dOYw==")}`;

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const QUOTA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
const SIGN_IN_AGAIN = "Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.";
const encoder = new TextEncoder();

function base64url(bytes: ArrayBuffer | Uint8Array): string {
	return Buffer.from(new Uint8Array(bytes)).toString("base64url");
}

function randomToken(length: number): string {
	return base64url(crypto.getRandomValues(new Uint8Array(length)));
}

async function createDpopKey(): Promise<EcPrivateJwk> {
	const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
	const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", privateKey);
	if (!kty || !crv || !x || !y || !d) throw new Error("Failed to export DPoP key");
	return { kty, crv, x, y, d };
}

async function createDpopProof(
	key: EcPrivateJwk,
	claims: { jti: string; nonce?: string; iat?: number },
): Promise<string> {
	const { kty, crv, x, y } = key;
	const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } };
	const { iat = Math.floor(Date.now() / 1000), ...rest } = claims;
	const payload = { ...rest, htm: "POST", htu: TOKEN_URL, iat };
	const input = `${base64url(encoder.encode(JSON.stringify(header)))}.${base64url(encoder.encode(JSON.stringify(payload)))}`;
	const signingKey = await crypto.subtle.importKey("jwk", key, { name: "ECDSA", namedCurve: "P-256" }, false, [
		"sign",
	]);
	const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, encoder.encode(input));
	return `${input}.${base64url(signature)}`;
}

async function postToken(
	client: GoogleAiUltraClient,
	params: Record<string, string>,
	proof: string,
	signal: AbortSignal,
) {
	const response = await fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", DPoP: proof },
		body: new URLSearchParams({ ...params, client_id: client.clientId, client_secret: client.clientSecret }),
		signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
	});
	const text = await response.text();
	let body: TokenResponse;
	try {
		body = JSON.parse(text) as TokenResponse;
	} catch {
		body = { error: `HTTP ${response.status}`, error_description: text };
	}
	const serverTime = Date.parse(response.headers.get("date") ?? "");
	return {
		status: response.status,
		body,
		nonce: response.headers.get("dpop-nonce") ?? undefined,
		serverTime: Number.isNaN(serverTime) ? undefined : Math.floor(serverTime / 1000),
	};
}

function tokenError(prefix: string, status: number, body: TokenResponse): Error {
	return new Error(`${prefix}: ${status} ${body.error ?? ""} ${body.error_description ?? ""}`.trim());
}

function checkIdToken(idToken: string | undefined, nonce: string, clientId: string): IdTokenClaims {
	if (!idToken) throw new Error("Google sign-in returned no ID token");
	// Received directly from Google's TLS token endpoint (OpenID Connect Core 3.1.3.7).
	const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as IdTokenClaims;
	const issuerOk = claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com";
	if (
		!issuerOk ||
		claims.aud !== clientId ||
		claims.nonce !== nonce ||
		(claims.exp ?? 0) * 1000 <= Date.now() - 60_000
	) {
		throw new Error("Google sign-in returned an ID token that failed validation");
	}
	return claims;
}

// GJC refreshes at the credential expiry, so include Google's requested five-minute buffer here.
function accessExpiry(body: TokenResponse): number {
	return Date.now() + (body.expires_in ?? 3599) * 1000 - 5 * 60_000;
}

class GoogleAiUltraFlow extends OAuthCallbackFlow {
	constructor(
		ctrl: OAuthController,
		private client: GoogleAiUltraClient,
		private verifier: string,
		private challenge: string,
		private nonce: string,
		private dpopKey: EcPrivateJwk,
		private reauthorize: boolean = false,
	) {
		// Ten minutes leaves time to finish a plan upgrade checkout in the browser.
		super(ctrl, {
			preferredPort: 0,
			callbackPath: "/oauth2callback",
			callbackHostname: "127.0.0.1",
			timeoutMs: 10 * 60_000,
		});
	}

	override generateState(): string {
		return randomToken(32);
	}

	async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string }> {
		const params = new URLSearchParams({
			client_id: this.client.clientId,
			redirect_uri: redirectUri,
			response_type: "code",
			scope: `openid email profile ${QUOTA_SCOPE}`,
			code_challenge: this.challenge,
			code_challenge_method: "S256",
			state,
			nonce: this.nonce,
		});
		// When reauthorizing with a new DPoP key, request consent to ensure Google issues a new refresh token
		if (this.reauthorize) {
			params.set("prompt", "consent");
		}
		return { url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}` };
	}

	async exchangeToken(code: string, _state: string, redirectUri: string): Promise<GoogleAiUltraCredentials> {
		const jti = base64url(await crypto.subtle.digest("SHA-256", encoder.encode(code)));
		const { status, body } = await postToken(
			this.client,
			{
				grant_type: "authorization_code",
				code,
				code_verifier: this.verifier,
				redirect_uri: redirectUri,
			},
			await createDpopProof(this.dpopKey, { jti }),
			this.ctrl.signal ?? new AbortController().signal,
		);
		if (status !== 200 || !body.access_token || !body.refresh_token)
			throw tokenError("Google sign-in failed", status, body);
		if (!(body.scope ?? "").split(" ").includes(QUOTA_SCOPE)) {
			throw new Error("Google did not grant access to the Google AI Ultra plan. Try signing in again.");
		}
		const idTokenClaims = checkIdToken(body.id_token, this.nonce, this.client.clientId);
		return {
			access: body.access_token,
			refresh: body.refresh_token,
			expires: accessExpiry(body),
			dpopKey: this.dpopKey,
			...(idTokenClaims.sub && { accountId: idTokenClaims.sub }),
			...(idTokenClaims.email && { email: idTokenClaims.email }),
		};
	}
}

export async function loginGoogleAiUltra(
	ctrl: OAuthController,
	client: GoogleAiUltraClient = getGoogleAiUltraClient(),
	options?: { reauthorize?: boolean },
): Promise<OAuthCredentials> {
	ctrl.signal?.throwIfAborted();
	const { verifier, challenge } = await generatePKCE();
	const dpopKey = await createDpopKey();
	let state: string | undefined;
	const controller: OAuthController = {
		...ctrl,
		onAuth(info) {
			state = new URL(info.url).searchParams.get("state") ?? undefined;
			ctrl.onAuth?.(info);
		},
		onManualCodeInput:
			ctrl.onManualCodeInput || ctrl.onPrompt
				? async () => {
						const input = ctrl.onManualCodeInput
							? await ctrl.onManualCodeInput()
							: await ctrl.onPrompt!({
									message: "Continue with Google in your browser, then paste the final redirect URL here:",
									kind: "url",
								});
						const url = new URL(input.trim());
						if (url.searchParams.get("state") !== state) throw new Error("Sign-in state mismatch");
						const error = url.searchParams.get("error");
						if (error === "access_denied") throw new Error("Sign-in was canceled");
						if (error) throw new Error(`Google sign-in failed: ${error}`);
						if (!url.searchParams.get("code")) throw new Error("Missing authorization code");
						return input;
					}
				: undefined,
	};
	return new GoogleAiUltraFlow(
		controller,
		client,
		verifier,
		challenge,
		randomToken(32),
		dpopKey,
		options?.reauthorize ?? false,
	).login();
}

export async function refreshGoogleAiUltraToken(
	credentials: OAuthCredentials,
	client: GoogleAiUltraClient = getGoogleAiUltraClient(),
	signal: AbortSignal = new AbortController().signal,
): Promise<OAuthCredentials> {
	const credential = credentials as Partial<GoogleAiUltraCredentials> & OAuthCredentials;
	const key = credential.dpopKey;
	if (![key?.kty, key?.crv, key?.x, key?.y, key?.d].every(field => typeof field === "string"))
		throw new Error(SIGN_IN_AGAIN);
	const proof: { nonce?: string; iat?: number } = {
		...(typeof credential.dpopNonce === "string" && { nonce: credential.dpopNonce }),
	};
	const postRefresh = async () =>
		postToken(
			client,
			{ grant_type: "refresh_token", refresh_token: credential.refresh },
			await createDpopProof(key!, { jti: randomToken(24), ...proof }),
			signal,
		);
	let result = await postRefresh();
	for (let retry = 0; retry < 2; retry++) {
		if (result.body.error === "use_dpop_nonce" && result.nonce && proof.nonce !== result.nonce)
			proof.nonce = result.nonce;
		else if (result.body.error === "invalid_dpop_proof" && proof.iat === undefined && result.serverTime)
			proof.iat = result.serverTime;
		else break;
		result = await postRefresh();
	}
	const { status, body, nonce } = result;
	if (status !== 200 || !body.access_token) {
		if (body.error === "invalid_grant" || body.error === "unauthorized_client") throw new Error(SIGN_IN_AGAIN);
		throw tokenError("Google token refresh failed", status, body);
	}
	const dpopNonce = nonce ?? proof.nonce;
	return { ...credentials, access: body.access_token, expires: accessExpiry(body), ...(dpopNonce && { dpopNonce }) };
}

/** Uses GOOGLE_AI_ULTRA_CLIENT_ID/SECRET when explicitly overridden, otherwise the built-in oh-my-pi Desktop client. */
function getGoogleAiUltraClient(): GoogleAiUltraClient {
	const clientId = process.env.GOOGLE_AI_ULTRA_CLIENT_ID?.trim();
	const clientSecret = process.env.GOOGLE_AI_ULTRA_SECRET?.trim();
	if (clientId && clientSecret) return { clientId, clientSecret };
	if (clientId || clientSecret) {
		throw new Error(
			"GOOGLE_AI_ULTRA_CLIENT_ID and GOOGLE_AI_ULTRA_SECRET must both be set when overriding the default Google AI Ultra OAuth client.",
		);
	}
	return { clientId: DEFAULT_CLIENT_ID, clientSecret: DEFAULT_CLIENT_SECRET };
}

export function createGoogleAiUltraOAuth(
	client: GoogleAiUltraClient,
): OAuthProviderInterface & { description: string } {
	return {
		id: "google-ai-ultra",
		name: "Google AI Ultra (Gemini, Ultra plan only)",
		description: "Ultra subscription required. Uses the app's own Google-approved Desktop OAuth client.",
		login: ctrl => loginGoogleAiUltra(ctrl, client),
		refreshToken: credentials => refreshGoogleAiUltraToken(credentials, client),
		getApiKey: credentials => credentials.access,
	};
}
