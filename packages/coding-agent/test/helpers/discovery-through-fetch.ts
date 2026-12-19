import { afterEach, beforeEach, type Mock, spyOn } from "bun:test";
import * as loopbackTransport from "@gajae-code/ai/utils/loopback-transport";

export interface DiscoveryThroughFetch {
	/** Puts the real discovery transport (direct loopback socket) back for the current test. */
	useDirectTransport(): void;
}

/**
 * Sends every model-discovery request of the calling test file through the global
 * `fetch`, so in-process `hookFetch` stubs keep answering catalog requests that the
 * runtime dials over the direct loopback socket. Tests about the transport itself call
 * `useDirectTransport()`, and the child-process proxy tests never install this.
 */
export function routeDiscoveryThroughGlobalFetch(): DiscoveryThroughFetch {
	let spy: Mock<typeof loopbackTransport.fetchDiscovery> | undefined;
	const restore = () => {
		spy?.mockRestore();
		spy = undefined;
	};
	beforeEach(() => {
		spy = spyOn(loopbackTransport, "fetchDiscovery").mockImplementation((input, init) =>
			globalThis.fetch(input, init),
		);
	});
	afterEach(restore);
	return { useDirectTransport: restore };
}
