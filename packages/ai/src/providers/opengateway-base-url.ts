import { type EndpointConfiguration, readEndpointConfiguration } from "@gajae-code/utils";

export const OPENGATEWAY_BASE_URL = "https://apis.opengateway.ai/v1";

function isDefaultOpenGatewayBaseUrl(baseUrl: string): boolean {
	try {
		const url = new URL(baseUrl.trim().replace(/\/+$/, ""));
		return (
			url.origin === "https://apis.opengateway.ai" &&
			url.username === "" &&
			url.password === "" &&
			(url.pathname === "" || url.pathname === "/" || url.pathname === "/v1") &&
			url.search === "" &&
			url.hash === ""
		);
	} catch {
		return false;
	}
}

/** Resolve OpenGateway routing from explicit config, trusted captured env, or the default. */
export function resolveOpenGatewayProviderBaseUrl(
	baseUrl: string | undefined,
	endpointConfiguration?: EndpointConfiguration,
): string {
	const envBaseUrl = readEndpointConfiguration(endpointConfiguration, "OPENGATEWAY_BASE_URL");
	const configuredBaseUrl = baseUrl?.trim();
	if (envBaseUrl && (!configuredBaseUrl || isDefaultOpenGatewayBaseUrl(configuredBaseUrl))) return envBaseUrl;
	return configuredBaseUrl || envBaseUrl || OPENGATEWAY_BASE_URL;
}
