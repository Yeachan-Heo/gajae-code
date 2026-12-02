/**
 * Antigravity OAuth flow (Gemini, Claude, GPT-OSS via Google Cloud)
 * Uses different OAuth credentials than google-gemini-cli for access to additional models.
 */
import { getAntigravityRequestHeaders } from "../../providers/google-gemini-headers";
import { oauthFetch, runGoogleOAuthLogin, throwIfLoginCancelled } from "./google-oauth-shared";
import type { OAuthController, OAuthCredentials } from "./types";

const decode = (s: string) => atob(s);
const CLIENT_ID = decode(
	"MTA3MTAwNjA2MDU5MS10bWhzc2luMmgyMWxjcmUyMzV2dG9sb2poNGc0MDNlcC5hcHBzLmdvb2dsZXVzZXJjb250ZW50LmNvbQ==",
);
const CLIENT_SECRET = decode("R09DU1BYLUs1OEZXUjQ4NkxkTEoxbUxCOHNYQzR6NnFEQWY=");
const CALLBACK_PORT = 51121;
const CALLBACK_PATH = "/oauth-callback";

const SCOPES = [
	"https://www.googleapis.com/auth/cloud-platform",
	"https://www.googleapis.com/auth/userinfo.email",
	"https://www.googleapis.com/auth/userinfo.profile",
	"https://www.googleapis.com/auth/cclog",
	"https://www.googleapis.com/auth/experimentsandconfigs",
];

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CLOUD_CODE_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const LOAD_CODE_ASSIST_URL = `${CLOUD_CODE_ENDPOINT}/v1internal:loadCodeAssist`;
const ONBOARD_USER_URL = `${CLOUD_CODE_ENDPOINT}/v1internal:onboardUser`;
const OPERATIONS_URL = `${CLOUD_CODE_ENDPOINT}/v1internal`;
const FREE_TIER_ID = "free-tier";
const ONBOARD_TIMEOUT_MS = 30_000;
const ONBOARD_POLL_INTERVAL_MS = 1_000;

interface LoadCodeAssistPayload {
	currentTier?: { id?: string } | null;
	paidTier?: { id?: string } | null;
	allowedTiers?: Array<{ id?: string; isDefault?: boolean }>;
	ineligibleTiers?: Array<{ tierId?: string; reasonMessage?: string; validationUrl?: string }>;
	cloudaicompanionProject?: string;
}

interface OperationError {
	code?: number;
	message?: string;
}

interface OnboardOperation {
	name?: string;
	done?: boolean;
	error?: OperationError | null;
	response?: {
		"@type"?: string;
		cloudaicompanionProject?: string;
	} | null;
}

interface CloudCodeContext {
	headers: Record<string, string>;
	signal?: AbortSignal;
}

interface CloudCodeRequest extends CloudCodeContext {
	label: string;
	url: string;
	method: "GET" | "POST";
	body?: string;
	timeoutMs?: number;
}

export const ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA = Object.freeze({
	ideType: "ANTIGRAVITY",
	platform: "PLATFORM_UNSPECIFIED",
	pluginType: "GEMINI",
});

function extractProjectId(value: string | undefined): string | undefined {
	return value && value.length > 0 ? value : undefined;
}

function hasMessageField(payload: LoadCodeAssistPayload, field: "currentTier" | "paidTier"): boolean {
	return payload[field] !== undefined && payload[field] !== null;
}

function isFreeTierAllowed(payload: LoadCodeAssistPayload): boolean {
	return payload.allowedTiers?.some(tier => tier.id === FREE_TIER_ID) === true;
}

function getFreeTierIneligibility(
	payload: LoadCodeAssistPayload,
): { reasonMessage: string; validationUrl: string | undefined } | undefined {
	const tier = payload.ineligibleTiers?.find(candidate => candidate.tierId === FREE_TIER_ID);
	if (!tier?.reasonMessage) return undefined;
	return {
		reasonMessage: tier.reasonMessage,
		validationUrl: tier.validationUrl && tier.validationUrl.length > 0 ? tier.validationUrl : undefined,
	};
}

function assertFreeTierEligible(payload: LoadCodeAssistPayload): void {
	if (isFreeTierAllowed(payload)) return;
	const ineligibility = getFreeTierIneligibility(payload);
	if (!ineligibility) return;
	const validation = ineligibility.validationUrl ? `\n${ineligibility.validationUrl}` : "";
	throw new Error(`${ineligibility.reasonMessage}${validation}`);
}

function remainingOnboardTime(deadline: number): number {
	const remaining = deadline - Date.now();
	if (remaining > 0) return remaining;
	throw new Error(`onboardUser timed out after ${ONBOARD_TIMEOUT_MS}ms`);
}

function describeOperationError(error: OperationError): string {
	if (error.message) {
		return typeof error.code === "number" ? `${error.code}: ${error.message}` : error.message;
	}
	return JSON.stringify(error) ?? String(error);
}

async function requestCloudCodeAssist({
	label,
	url,
	method,
	headers,
	body,
	signal,
	timeoutMs,
}: CloudCodeRequest): Promise<unknown> {
	throwIfLoginCancelled(signal);
	const init: RequestInit = body === undefined ? { method, headers } : { method, headers, body };
	const response = await oauthFetch(url, init, { signal, timeoutMs });
	if (response.status !== 200) {
		const errorText = await response.text();
		throw new Error(`${label} failed: ${response.status} ${response.statusText}: ${errorText}`);
	}
	return response.json();
}

async function postLoadCodeAssist(
	context: CloudCodeContext,
	body: Record<string, unknown>,
): Promise<LoadCodeAssistPayload> {
	const payload = await requestCloudCodeAssist({
		...context,
		label: "loadCodeAssist",
		url: LOAD_CODE_ASSIST_URL,
		method: "POST",
		body: JSON.stringify(body),
	});
	return (payload as LoadCodeAssistPayload) || {};
}

async function loadCodeAssist(context: CloudCodeContext): Promise<LoadCodeAssistPayload> {
	let payload = await postLoadCodeAssist(context, {
		metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
	});
	const projectId = extractProjectId(payload.cloudaicompanionProject);
	if (!hasMessageField(payload, "paidTier") && projectId) {
		payload = await postLoadCodeAssist(context, {
			cloudaicompanionProject: projectId,
			metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
		});
	}
	return payload;
}

async function onboardUser(context: CloudCodeContext): Promise<void> {
	const deadline = Date.now() + ONBOARD_TIMEOUT_MS;
	let operation = (await requestCloudCodeAssist({
		...context,
		label: "onboardUser",
		url: ONBOARD_USER_URL,
		method: "POST",
		body: JSON.stringify({
			tierId: FREE_TIER_ID,
			metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
		}),
		timeoutMs: remainingOnboardTime(deadline),
	})) as OnboardOperation;

	while (true) {
		if (operation.done === true) {
			if (operation.error !== undefined && operation.error !== null) {
				throw new Error(`OnboardUser operation failed: ${describeOperationError(operation.error)}`);
			}
			if (operation.response === undefined || operation.response === null) {
				throw new Error("failed to unmarshal OnboardUserResponse");
			}
			return;
		}

		await Bun.sleep(Math.min(ONBOARD_POLL_INTERVAL_MS, remainingOnboardTime(deadline)));
		throwIfLoginCancelled(context.signal);

		const operationName = operation.name ?? "";
		if (operationName.length === 0) {
			throw new Error("onboardUser returned an operation without a name");
		}

		operation = (await requestCloudCodeAssist({
			...context,
			label: "onboardUser operation",
			url: `${OPERATIONS_URL}/${operationName}`,
			method: "GET",
			timeoutMs: remainingOnboardTime(deadline),
		})) as OnboardOperation;
	}
}

async function discoverProject(
	accessToken: string,
	onProgress?: (message: string) => void,
	signal?: AbortSignal,
): Promise<string> {
	const headers = {
		Authorization: `Bearer ${accessToken}`,
		"Content-Type": "application/json",
		...getAntigravityRequestHeaders(),
	};

	const context: CloudCodeContext = { headers, signal };

	onProgress?.("Checking Cloud Code Assist account status...");
	try {
		const initial = await loadCodeAssist(context);
		assertFreeTierEligible(initial);

		if (!hasMessageField(initial, "currentTier")) {
			onProgress?.("Provisioning the Antigravity free tier...");
			await onboardUser(context);
		}

		onProgress?.("Refreshing Cloud Code Assist project...");
		const refreshed = await loadCodeAssist(context);
		const projectId = extractProjectId(refreshed.cloudaicompanionProject);
		if (projectId) return projectId;

		throw new Error("loadCodeAssist did not return a cloudaicompanionProject");
	} catch (error) {
		throwIfLoginCancelled(signal);
		throw new Error(
			`Could not discover an Antigravity project. ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export async function loginAntigravity(ctrl: OAuthController): Promise<OAuthCredentials> {
	return runGoogleOAuthLogin(ctrl, {
		clientId: CLIENT_ID,
		clientSecret: CLIENT_SECRET,
		authUrl: AUTH_URL,
		tokenUrl: TOKEN_URL,
		scopes: SCOPES,
		callbackPort: CALLBACK_PORT,
		callbackPath: CALLBACK_PATH,
		discoverProject,
	});
}

/**
 * Refresh Antigravity token
 */
export async function refreshAntigravityToken(refreshToken: string, projectId: string): Promise<OAuthCredentials> {
	const response = await fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			refresh_token: refreshToken,
			grant_type: "refresh_token",
		}),
	});

	if (!response.ok) {
		const error = await response.text();
		throw new Error(`Antigravity token refresh failed: ${error}`);
	}

	const data = (await response.json()) as {
		access_token: string;
		expires_in: number;
		refresh_token?: string;
	};

	return {
		refresh: data.refresh_token || refreshToken,
		access: data.access_token,
		expires: Date.now() + data.expires_in * 1000 - 5 * 60 * 1000,
		projectId,
	};
}
