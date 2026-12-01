interface OooBridgeExtensionAPI {
	pi: unknown;
	on(
		event: "input" | "session_switch" | "session_context_clear" | "session_shutdown",
		handler: (event: unknown, context: unknown) => unknown,
	): void;
}

interface OooBridgeHost {
	createOuroborosOooBridge(): ((event: unknown, context: unknown) => unknown) & { reset(): Promise<void> };
}

export default function (pi: OooBridgeExtensionAPI) {
	const host = pi.pi as OooBridgeHost;
	const bridge = host.createOuroborosOooBridge();
	pi.on("input", bridge);
	// The interview belongs to one conversation: drop it when the session changes (/new, /drop,
	// resume, fork), when its context is cleared (/clear, SDK or remote clear), and on shutdown (/exit).
	pi.on("session_switch", () => bridge.reset());
	pi.on("session_context_clear", () => bridge.reset());
	pi.on("session_shutdown", () => bridge.reset());
}
