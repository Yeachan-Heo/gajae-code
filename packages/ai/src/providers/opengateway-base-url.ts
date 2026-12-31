import { type EndpointConfiguration, readEndpointConfiguration } from "@gajae-code/utils";

export const OPENGATEWAY_BASE_URL = "https://apis.opengateway.ai/v1";

/** Resolve OpenGateway routing from explicit config, trusted captured env, or the default. */
export function resolveOpenGatewayProviderBaseUrl(
	baseUrl: string | undefined,
	endpointConfiguration?: EndpointConfiguration,
): string {
	const envBaseUrl = readEndpointConfiguration(endpointConfiguration, "OPENGATEWAY_BASE_URL");
	const configuredBaseUrl = baseUrl?.trim();
	if (envBaseUrl && (!configuredBaseUrl || configuredBaseUrl === OPENGATEWAY_BASE_URL)) return envBaseUrl;
	return configuredBaseUrl || envBaseUrl || OPENGATEWAY_BASE_URL;
}
