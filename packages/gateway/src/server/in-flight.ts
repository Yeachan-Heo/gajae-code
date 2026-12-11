/** Wraps a periodic task: a call made while the previous run is unsettled calls `onSkip` and does not run. */
export function skipWhileInFlight(run: () => Promise<unknown>, onSkip: () => void): () => Promise<void> {
	let inFlight = false;
	return async () => {
		if (inFlight) {
			onSkip();
			return;
		}
		inFlight = true;
		try {
			await run();
		} finally {
			inFlight = false;
		}
	};
}
