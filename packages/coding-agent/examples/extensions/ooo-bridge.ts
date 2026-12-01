interface OooBridgeExtensionAPI {
	pi: unknown;
	on(
		event: "input" | "session_switch" | "session_context_clear" | "session_shutdown",
		handler: (event: unknown, context: unknown) => unknown,
	): void;
}

interface OooBridgeHost {
	createOuroborosOooBridge(options?: {
		resetOn?: "lifecycle";
	}): ((event: unknown, context: unknown) => unknown) & { reset(): Promise<void> };
}

export default function (pi: OooBridgeExtensionAPI) {
	const host = pi.pi as OooBridgeHost;
	// Resets come only from the session's lifecycle, never from input text: drop the interview when
	// the session changes (/new, /drop, resume, fork), when its context is cleared (/clear, SDK or
	// remote clear), and on shutdown (/exit).
	const bridge = host.createOuroborosOooBridge({ resetOn: "lifecycle" });
	pi.on("input", bridge);
	pi.on("session_switch", () => bridge.reset());
	pi.on("session_context_clear", () => bridge.reset());
	pi.on("session_shutdown", () => bridge.reset());
}
