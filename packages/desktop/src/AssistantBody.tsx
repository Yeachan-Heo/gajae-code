import type { DesktopMessage, DesktopMessageBlock } from "@gajae-code/desktop-host/protocol";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Button, ErrorBanner } from "./components";
import { t } from "./i18n";
import { useWorkspaceBridge, type WorkspaceBridge } from "./RemoteWorkspace";

interface AssistantBodyPayload {
	text: string;
	blocks?: DesktopMessageBlock[];
}

interface InflightRequest {
	token: symbol;
	cancel: () => void;
}

interface ChunkRuntime {
	identity: string;
	/** The workspace requester whose replies populate this runtime. */
	requester: WorkspaceBridge["request"];
	/** Chunk text by `index:hash`; an unchanged prefix survives appends in the same session and epoch. */
	cache: Map<string, string>;
	/** Requests currently in flight, keyed like `cache`. */
	inflight: Map<string, InflightRequest>;
	/** Failed keys stay failed until the reader retries, so a failure never spins. */
	failed: Set<string>;
	currentKeys: Set<string>;
	parseFailedKey: string | null;
	parsedKey: string | null;
}

interface LoadedBody {
	identity: string;
	body: AssistantBodyPayload;
}

interface BodyError {
	identity: string;
	message: string;
	/** A parse failure has every chunk cached, so Retry must fetch the snapshot again. */
	refetch: boolean;
}

interface LatestBody {
	identity: string;
	messageId: string;
	sessionId: string;
	secretEpoch: number;
	chunks: string[];
	chunksKey: string;
}

interface LastVisibleBody {
	identity: string;
	body: AssistantBodyPayload;
}

function isMessageBlock(value: unknown): value is DesktopMessageBlock {
	if (!value || typeof value !== "object") return false;
	const block = value as Record<string, unknown>;
	switch (block.type) {
		case "text":
		case "thinking":
			return typeof block.text === "string";
		case "image":
			return (
				typeof block.data === "string" &&
				(block.mimeType === "image/png" ||
					block.mimeType === "image/jpeg" ||
					block.mimeType === "image/gif" ||
					block.mimeType === "image/webp")
			);
		case "image-unavailable":
			return typeof block.reason === "string";
		default:
			return false;
	}
}

function parseBody(serialized: string): AssistantBodyPayload {
	const value: unknown = JSON.parse(serialized);
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(t("shell.requestFailed"));
	const record = value as { text?: unknown; blocks?: unknown };
	if (typeof record.text !== "string") throw new Error(t("shell.requestFailed"));
	if (record.blocks === undefined) return { text: record.text };
	if (!Array.isArray(record.blocks) || !record.blocks.every(isMessageBlock)) {
		throw new Error(t("shell.requestFailed"));
	}
	return { text: record.text, blocks: record.blocks };
}

function applyBody(message: DesktopMessage, body: AssistantBodyPayload): DesktopMessage {
	return { ...message, text: body.text, blocks: body.blocks };
}

function hasVisibleContent(message: DesktopMessage): boolean {
	const blocks = message.blocks;
	if (blocks) {
		return blocks.some(block => block.type === "image" || block.type === "image-unavailable" || !!block.text.trim());
	}
	return !!message.text.trim();
}

/** Identity of the body's session, view, message and redaction generation; absent when any part is missing. */
function bodyGeneration(message: DesktopMessage, view: string): string | null {
	const scope = message.bodyRef ?? message.bodyIdentity;
	if (!scope) return null;
	if (typeof message.id !== "string" || !message.id) return null;
	if (typeof scope.sessionId !== "string" || !scope.sessionId) return null;
	if (typeof scope.secretEpoch !== "number" || !Number.isSafeInteger(scope.secretEpoch) || scope.secretEpoch < 0)
		return null;
	return `${scope.sessionId}\u0000${message.id}\u0000${scope.secretEpoch}\u0000${view}`;
}

function failureText(failure: unknown): string {
	return failure instanceof Error && failure.message ? failure.message : t("shell.requestFailed");
}

const BODY_REQUEST_CONCURRENCY = 4;
const BODY_REQUEST_TIMEOUT_MS = 10_000;
const MAX_QUEUE_FULL_RETRIES = 3;
const QUEUE_FULL_RETRY_DELAY_MS = 50;

function isQueueFullFailure(failure: unknown): boolean {
	const message = failure instanceof Error ? failure.message : typeof failure === "string" ? failure : "";
	return /queue is full/i.test(message);
}

interface BodyRequestTask {
	/** Queued work is dropped when its message unmounted or its chunk was replaced. */
	isStale: () => boolean;
	drop: () => void;
	start: (release: () => void) => void;
}

let activeBodyRequests = 0;
const bodyRequestQueue: BodyRequestTask[] = [];

function drainBodyRequestQueue(): void {
	while (activeBodyRequests < BODY_REQUEST_CONCURRENCY && bodyRequestQueue.length > 0) {
		const task = bodyRequestQueue.shift()!;
		if (task.isStale()) {
			task.drop();
			continue;
		}
		activeBodyRequests++;
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			activeBodyRequests--;
			drainBodyRequestQueue();
		};
		task.start(release);
	}
}

function enqueueBodyRequest(task: BodyRequestTask): void {
	bodyRequestQueue.push(task);
	drainBodyRequestQueue();
}

function cancelRuntime(runtime: ChunkRuntime | null): void {
	if (!runtime) return;
	for (const entry of [...runtime.inflight.values()]) entry.cancel();
	runtime.inflight.clear();
}

/**
 * Loads a large assistant answer referenced by `bodyRef` before handing it to `Message`.
 * Chunks are cached by index and hash for this session and secret epoch, so appends in the
 * same epoch reuse the unchanged prefix and keep the previous complete body visible until the
 * new snapshot parses. A new session or secret epoch discards the cache and in-flight replies.
 */
export function AssistantBody({
	message,
	children,
	view = "",
}: {
	message: DesktopMessage;
	/** Ownership and generation of the view rendering this row; a change discards cached and in-flight chunks. */
	view?: string;
	children: (message: DesktopMessage) => ReactNode;
}) {
	const { request } = useWorkspaceBridge();
	const bodyRef = message.bodyRef;
	const identity = bodyRef ? `${bodyRef.sessionId}\u0000${message.id}\u0000${bodyRef.secretEpoch}\u0000${view}` : "";
	const chunksKey = bodyRef ? bodyRef.chunks.join("\u0000") : "";

	const [loaded, setLoaded] = useState<LoadedBody | null>(null);
	const [error, setError] = useState<BodyError | null>(null);
	const runtimeRef = useRef<ChunkRuntime | null>(null);
	const latestRef = useRef<LatestBody | null>(null);
	const lastVisibleRef = useRef<LastVisibleBody | null>(null);
	const requestRef = useRef(request);
	if (requestRef.current !== request) {
		requestRef.current = request;
		lastVisibleRef.current = null;
	}
	const mountedRef = useRef(true);
	const generation = bodyGeneration(message, view);
	if (lastVisibleRef.current && lastVisibleRef.current.identity !== generation) lastVisibleRef.current = null;
	latestRef.current =
		bodyRef && identity
			? {
					identity,
					messageId: message.id,
					sessionId: bodyRef.sessionId,
					secretEpoch: bodyRef.secretEpoch,
					chunks: bodyRef.chunks,
					chunksKey,
				}
			: null;

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			cancelRuntime(runtimeRef.current);
			runtimeRef.current = null;
		};
	}, []);

	const pump = useCallback(() => {
		const latest = latestRef.current;
		const runtime = runtimeRef.current;
		if (
			!mountedRef.current ||
			!latest ||
			!runtime ||
			runtime.identity !== latest.identity ||
			runtime.requester !== requestRef.current
		)
			return;
		const { identity: owner, messageId, sessionId, chunks, chunksKey: currentChunksKey } = latest;
		const requester = requestRef.current;
		const keys = chunks.map((hash, index) => `${index}:${hash}`);
		const currentKeys = new Set(keys);
		for (const [key, entry] of [...runtime.inflight]) if (!currentKeys.has(key)) entry.cancel();
		runtime.currentKeys = currentKeys;
		for (const key of [...runtime.cache.keys()]) if (!currentKeys.has(key)) runtime.cache.delete(key);
		for (const key of [...runtime.failed]) if (!currentKeys.has(key)) runtime.failed.delete(key);
		if (runtime.failed.size === 0 && runtime.parseFailedKey !== currentChunksKey) {
			setError(previous => (previous?.identity === owner ? null : previous));
		}
		if (chunks.length === 0) return;

		for (let index = 0; index < chunks.length; index++) {
			const hash = chunks[index]!;
			const key = keys[index]!;
			if (runtime.cache.has(key) || runtime.inflight.has(key) || runtime.failed.has(key)) continue;
			const token = Symbol(key);
			let finished = false;
			let retrying = false;
			let retries = 0;
			let retryTimer: ReturnType<typeof setTimeout> | undefined;
			let attemptTimer: ReturnType<typeof setTimeout> | undefined;
			let releaseCurrent: (() => void) | undefined;
			let abortAttempt: (() => void) | undefined;
			const drop = () => {
				if (finished) return;
				finished = true;
				if (retryTimer !== undefined) {
					clearTimeout(retryTimer);
					retryTimer = undefined;
				}
				if (attemptTimer !== undefined) {
					clearTimeout(attemptTimer);
					attemptTimer = undefined;
				}
				abortAttempt?.();
				abortAttempt = undefined;
				if (runtime.inflight.get(key)?.token === token) runtime.inflight.delete(key);
				releaseCurrent?.();
			};
			const entry: InflightRequest = { token, cancel: drop };
			runtime.inflight.set(key, entry);
			const current = () =>
				!finished &&
				mountedRef.current &&
				runtimeRef.current === runtime &&
				runtime.requester === requestRef.current &&
				latestRef.current?.identity === owner &&
				runtime.currentKeys.has(key) &&
				runtime.inflight.get(key)?.token === token;
			const task: BodyRequestTask = {
				isStale: () => !current(),
				drop,
				start: release => {
					retrying = false;
					releaseCurrent = release;
					if (finished) {
						release();
						return;
					}
					const controller = new AbortController();
					abortAttempt = () => controller.abort();
					attemptTimer = setTimeout(() => {
						attemptTimer = undefined;
						if (!current()) return;
						runtime.failed.add(key);
						setError({ identity: owner, message: t("shell.requestFailed"), refetch: false });
						drop();
						pump();
					}, BODY_REQUEST_TIMEOUT_MS);
					void requester<{ text: string }>("message.body", { sessionId, messageId, index, hash }, undefined, {
						signal: controller.signal,
					})
						.then(result => {
							if (!current()) return;
							if (!result || typeof result.text !== "string") throw new Error(t("shell.requestFailed"));
							runtime.cache.set(key, result.text);
						})
						.catch(failure => {
							if (!current()) return;
							if (isQueueFullFailure(failure) && retries < MAX_QUEUE_FULL_RETRIES) {
								retries++;
								retrying = true;
								if (attemptTimer !== undefined) {
									clearTimeout(attemptTimer);
									attemptTimer = undefined;
								}
								retryTimer = setTimeout(() => {
									retryTimer = undefined;
									if (task.isStale()) {
										task.drop();
										return;
									}
									enqueueBodyRequest(task);
								}, QUEUE_FULL_RETRY_DELAY_MS * retries);
								return;
							}
							runtime.failed.add(key);
							setError({ identity: owner, message: failureText(failure), refetch: false });
						})
						.finally(() => {
							if (attemptTimer !== undefined) {
								clearTimeout(attemptTimer);
								attemptTimer = undefined;
							}
							abortAttempt = undefined;
							if (!retrying) {
								if (runtime.inflight.get(key)?.token === token) runtime.inflight.delete(key);
								finished = true;
							}
							release();
							if (releaseCurrent === release) releaseCurrent = undefined;
							if (runtimeRef.current === runtime) pump();
						});
				},
			};
			enqueueBodyRequest(task);
		}

		if (!keys.every(key => runtime.cache.has(key))) return;
		if (runtime.parsedKey === currentChunksKey || runtime.parseFailedKey === currentChunksKey) return;
		let body: AssistantBodyPayload;
		try {
			body = parseBody(keys.map(key => runtime.cache.get(key)!).join(""));
		} catch {
			runtime.parseFailedKey = currentChunksKey;
			runtime.parsedKey = null;
			setError({ identity: owner, message: t("shell.requestFailed"), refetch: true });
			return;
		}
		runtime.parseFailedKey = null;
		runtime.parsedKey = currentChunksKey;
		setError(previous => (previous?.identity === owner ? null : previous));
		setLoaded({ identity: owner, body });
	}, [request]);

	useEffect(() => {
		const latest = latestRef.current;
		if (!latest) {
			cancelRuntime(runtimeRef.current);
			runtimeRef.current = null;
			setLoaded(previous => (previous ? null : previous));
			setError(previous => (previous ? null : previous));
			return;
		}
		let runtime = runtimeRef.current;
		const requesterChanged = runtime !== null && runtime.requester !== request;
		if (!runtime || runtime.identity !== latest.identity || requesterChanged) {
			cancelRuntime(runtime);
			runtime = {
				identity: latest.identity,
				requester: request,
				cache: new Map(),
				inflight: new Map(),
				failed: new Set(),
				currentKeys: new Set(),
				parseFailedKey: null,
				parsedKey: null,
			};
			runtimeRef.current = runtime;
			setLoaded(previous => (previous?.identity === latest.identity && !requesterChanged ? previous : null));
			setError(previous => (previous?.identity === latest.identity && !requesterChanged ? previous : null));
		}
		pump();
	}, [chunksKey, identity, message.id, pump, request]);

	const resolved = loaded?.identity === identity ? applyBody(message, loaded.body) : undefined;
	const visibleError = error?.identity === identity ? error : undefined;
	const fallback =
		bodyRef && !resolved && generation && lastVisibleRef.current?.identity === generation
			? applyBody(message, lastVisibleRef.current.body)
			: undefined;
	const rendered = children(resolved ?? fallback ?? message);
	if (!bodyRef) {
		if (generation && hasVisibleContent(message)) {
			lastVisibleRef.current = { identity: generation, body: { text: message.text, blocks: message.blocks } };
		}
		return rendered;
	}
	if (resolved && generation && hasVisibleContent(resolved)) {
		lastVisibleRef.current = { identity: generation, body: { text: resolved.text, blocks: resolved.blocks } };
	}
	if (!visibleError) return rendered;

	const retry = () => {
		const latest = latestRef.current;
		const runtime = runtimeRef.current;
		if (!latest || !runtime || runtime.identity !== latest.identity || runtime.requester !== request) return;
		const owner = latest.identity;
		runtime.failed.clear();
		runtime.parseFailedKey = null;
		if (visibleError.refetch) {
			runtime.cache.clear();
			runtime.parsedKey = null;
		}
		setError(previous => (previous?.identity === owner ? null : previous));
		pump();
	};

	return (
		<>
			{rendered}
			<div className="message-body-error">
				<ErrorBanner>{visibleError.message}</ErrorBanner>
				<Button onClick={retry}>{t("catalog.retry")}</Button>
			</div>
		</>
	);
}
