/**
 * Child-process discovery probes assert transport and proxy routing, not machine
 * speed. The product bounds loopback catalog probes to 150-500 ms (Ollama
 * 150/250 ms, llama.cpp 150/250 ms, Rapid-MLX/vLLM/SGLang 500 ms); a loaded host
 * can starve a freshly started child past those bounds and turn a transport
 * assertion into a timing failure.
 *
 * Widen only those sub-second deadlines inside the probe process. The product
 * timeout stays unchanged for every in-process test and real session.
 */
const LOOPBACK_DISCOVERY_TIMEOUT_CEILING_MS = 500;
const PROBE_LOOPBACK_DISCOVERY_TIMEOUT_MS = 5_000;

export function widenLoopbackDiscoveryTimeouts(): void {
	const productTimeout = AbortSignal.timeout;
	AbortSignal.timeout = (milliseconds: number) =>
		productTimeout.call(
			AbortSignal,
			milliseconds <= LOOPBACK_DISCOVERY_TIMEOUT_CEILING_MS ? PROBE_LOOPBACK_DISCOVERY_TIMEOUT_MS : milliseconds,
		);
}
