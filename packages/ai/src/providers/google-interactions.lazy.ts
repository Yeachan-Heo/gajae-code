/**
 * Lazy-loaded google-interactions stream provider.
 * Defers the full implementation import until first use.
 */

import type { StreamFunction } from "../types";

let cachedStream: StreamFunction<"google-interactions"> | undefined;

/**
 * Get the google-interactions stream function (lazy-loaded).
 * Caches the implementation to avoid repeated module loads.
 */
export function googleInteractionsApi(): StreamFunction<"google-interactions"> {
	if (!cachedStream) {
		const { stream } = require("./google-interactions");
		cachedStream = stream as StreamFunction<"google-interactions">;
	}
	return cachedStream;
}
