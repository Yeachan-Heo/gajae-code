// TEST ONLY: manual Ego QA transport. Never imported by the desktop product.
// Run with Bun; fetch bootstrapUrl from Node and pass its text as the CDP
// Page.addScriptToEvaluateOnNewDocument `source`, then navigate to the allowed origin.
// Zero-provider fixture: GJC_DESKTOP_QA_MODEL_FIXTURE=1 bun packages/desktop/scripts/host-ui-qa.ts
// LIVE=1 is incompatible. Fixture metadata is printed as one JSON bootstrap line.
// Wrapper-only controls, validated before anything is created and never passed to the Host:
//   GJC_DESKTOP_QA_LIFETIME_MINUTES=1..240 (default 15) bounds the run; on expiry the bridge
//     stops the Host and removes the temporary root.
//   GJC_DESKTOP_QA_INITIAL_HOLD=0 (fixture only; default 1) lets the first completion stream at
//     once instead of waiting for release(1). hold() still pauses the next completion.
//   GJC_DESKTOP_QA_REQUEST_LIMIT=1..512 (fixture only; default 64) completions per collection
//     before the fixture answers 429. A tool turn costs one completion per step plus one.
//   GJC_DESKTOP_QA_ONBOARDING=1 (fixture only) seeds the fixture provider with a credential
//     reference that is never set, so the Host starts with no available models. Saving the
//     fixture key (printed as modelFixture.onboardingCredential) through the app's normal
//     auth.setKey makes the three fixture models appear; any other provider or key gets 403.
// Scripted model turns (fixture mode), read from the newest user message; JSON fills the rest of the line:
//   qa-tool-call:<tool>[:<json object>]               one call
//   qa-tool-calls:[{"name":…,"arguments":{…}},…]      several calls in one response
//   qa-tool-chain:[step,…]                            step k answers after k assistant responses;
//     a step is one call object or an array of them, checked against the tools offered at that moment.
// A marker that names an unoffered tool or is malformed fails the turn with a 400 whose message says
// why. Ready-made demonstrations (QA_DEMONSTRATIONS in qa-model-fixture.ts, also printed with what each
// shows as modelFixture.demonstrations; a test keeps these lines in sync). Paste one line as a prompt:
//   failingRead: qa-tool-call:read:{"path":"qa-missing-file.txt"}
//   slowShell: qa-tool-call:bash:{"command":"sleep 4; echo slow call finished"}
//   edit: qa-tool-call:edit:{"path":"qa-edit-demo.txt","edits":[{"old_text":"status: draft\nreviewer: none","new_text":"status: reviewed\nreviewer: desktop-qa"}]}
//   editUndo: qa-tool-call:edit:{"path":"qa-edit-demo.txt","edits":[{"old_text":"status: reviewed\nreviewer: desktop-qa","new_text":"status: draft\nreviewer: none"}]}
//   multiCall: qa-tool-calls:[{"name":"read","arguments":{"path":"qa-edit-demo.txt"}},{"name":"find","arguments":{"paths":["*.move"]}},{"name":"search","arguments":{"pattern":"OWNED_DEFINITION_MARKER"}}]
//   searchThenTodo: qa-tool-chain:[{"name":"search_tool_bm25","arguments":{"query":"todo","limit":1}},{"name":"todo_write","arguments":{"ops":[{"op":"init","list":[{"phase":"Investigate","items":["Reproduce the expired-session sign-out","Read the session refresh middleware"]},{"phase":"Fix","items":["Refresh the token before retrying the request","Add a regression test for the retry"]},{"phase":"Verify","items":["Run the auth test suite","Check sign-in in the desktop app"]}]},{"op":"done","task":"Reproduce the expired-session sign-out"}]}}]
// edit is single use until editUndo runs. searchThenTodo activates the hidden todo_write through tool
// search and then calls it; run it in a fresh conversation, since a repeat finds nothing to activate.
// Browser controls: __qaFixture.status(), .hold(), .release(requestId),
// .gate(sessionId, 'approval'|'question'|'execution'), .gates(sessionId).
// .hostStatus(sessionId) reads the exact live SDK leaf. .coldRestart(sessionId) SIGKILLs
// and awaits the host, then recreates it on the SAME data/provider. Bootstrap/select
// through the normal app (reload is optional), then call hostStatus for after evidence.
// Gate controls emit/wait on real SDK gates only; the app owns presentation, answers and retirement ACKs.
// The first page load of each harness run clears the app's origin-keyed delivery-recovery database
// and composer drafts, so an earlier run's records never surface as orphans; reloads keep them.
// A storage error during that reset is left in window.__qaStorageResetError.
// Save status before teardown: the owned request/chunk artifact is removed with the QA root.
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import * as stream from "node:stream";
import { type DesktopMethod, MAX_FRAME_BYTES, parseRequest } from "@gajae-code/desktop-host/protocol";
import { LOCAL_DRAFTS_KEY } from "../src/composer-draft";
import { childDiagnostics } from "./child-diagnostics";
import {
	assertFixtureMode,
	fixtureEnvironment,
	fixtureLayout,
	type ModelFixture,
	observeFixtureSession,
	QA_DEFAULT_REQUEST_LIMIT,
	QA_DEMONSTRATIONS,
	QA_EDIT_DEMO_FILE,
	QA_KEY,
	QA_MAX_REQUEST_LIMIT,
	QA_MODEL_IDS,
	QA_PROVIDER,
	readFixtureGateControl,
	seedFixture,
	startModelFixture,
	validateFixtureEnvironment,
} from "./qa-model-fixture";

const fixtureMode = process.env.GJC_DESKTOP_QA_MODEL_FIXTURE === "1";
if (fixtureMode) assertFixtureMode(process.env);

function integerFlag(name: string, fallback: number, min: number, max: number): number {
	const value = process.env[name];
	if (value === undefined) return fallback;
	if (!/^[0-9]{1,4}$/.test(value) || Number(value) < min || Number(value) > max)
		throw new Error(`${name} must be an integer from ${min} to ${max}`);
	return Number(value);
}
function switchFlag(name: string, fallback: boolean): boolean {
	const value = process.env[name];
	if (value === undefined) return fallback;
	if (value !== "0" && value !== "1") throw new Error(`${name} must be 0 or 1`);
	return value === "1";
}
const lifetimeMinutes = integerFlag("GJC_DESKTOP_QA_LIFETIME_MINUTES", 15, 1, 240);
const initialHold = switchFlag("GJC_DESKTOP_QA_INITIAL_HOLD", true);
const requestLimit = integerFlag("GJC_DESKTOP_QA_REQUEST_LIMIT", QA_DEFAULT_REQUEST_LIMIT, 1, QA_MAX_REQUEST_LIMIT);
const onboarding = switchFlag("GJC_DESKTOP_QA_ONBOARDING", false);
if (!fixtureMode && (!initialHold || requestLimit !== QA_DEFAULT_REQUEST_LIMIT || onboarding))
	throw new Error(
		"GJC_DESKTOP_QA_INITIAL_HOLD, GJC_DESKTOP_QA_REQUEST_LIMIT and GJC_DESKTOP_QA_ONBOARDING require GJC_DESKTOP_QA_MODEL_FIXTURE=1",
	);

const uiOrigin = new URL(process.env.GJC_DESKTOP_QA_UI_ORIGIN ?? "http://127.0.0.1:1420");
if (
	uiOrigin.protocol !== "http:" ||
	uiOrigin.hostname !== "127.0.0.1" ||
	!uiOrigin.port ||
	Number(uiOrigin.port) < 1 ||
	uiOrigin.username ||
	uiOrigin.password ||
	uiOrigin.pathname !== "/" ||
	uiOrigin.search ||
	uiOrigin.hash
)
	throw new Error("Desktop QA requires one literal loopback HTTP origin with an explicit port.");
const origin = uiOrigin.origin;
const root = path.resolve(import.meta.dir, "../../..");
const token = crypto.randomUUID();
// Identifies this harness run in page storage. Distinct from the token, which authorizes requests.
const runId = crypto.randomUUID();
// The app's recovery database (src/delivery-recovery.ts) and the harness marker.
const RECOVERY_DATABASE = "gjc.desktop.delivery-recovery";
const QA_RUN_MARKER = "gjc.desktop.qa-run";
const allowed = new Set<DesktopMethod>([
	"bootstrap",
	"project.open",
	"session.create",
	"session.select",
	"session.rename",
	"session.star",
	"settings.get",
	"settings.set",
	"command.list",
	"command.run",
	"composer.complete",
	"history.get",
	"message.copyText",
	"session.delete",
	"queue.cancel",
	"delivery.ack",
	"abort",
	"models.list",
	"activity.get",
	"activity.detail",
	"activity.operate",
	"activity.acknowledge",
	"preferences.get",
	"preferences.apply",
	"gate.present",
	"gate.presented",
	"gate.answer",
	"gate.withdraw",
	"gate.retired",
	"question.answer",
	"operator.execute",
	"operator.get",
	"operator.abort",
	"operator.fold",
	"btw.open",
	"btw.get",
	"btw.submit",
	"btw.cancel",
	"btw.close",
	"mcp.get",
	"mcp.operate",
	"session.info",
	"session.pullRequest",
	"model.set",
	"goal.operate",
	"session.export",
	"session.fork",
	"session.revision",
	"session.release",
	"session.continue",
	"app.focus",
	// Allowed so the failure path is exercised: the isolated QA home has no
	// provider credentials, so a prompt fails before any network call.
	"prompt",
	"auth.providers",
	"auth.keyProviders",
	"auth.state",
	"tools.list",
	"tool.detail",
	"diff.get",
	"shutdown",
]);
if (fixtureMode) {
	allowed.add("project.close");
	allowed.add("message.body");
	allowed.add("thinking.set");
	allowed.add("auth.setKey");
	allowed.add("tools.set");
	// Provider setup against the isolated QA home. Changes are guarded below so no fake key reaches a
	// real provider; preset adds and import (discovery may read the machine's keychain) stay out.
	for (const method of [
		"auth.accounts.list",
		"auth.accounts.remove",
		"provider.presets.list",
		"provider.endpoint.get",
		"provider.endpoint.set",
		"provider.custom.add",
	] as const)
		allowed.add(method);
}

/** QA-only: a custom provider may point only at a reserved test domain or this machine, never probed. */
function qaCustomProviderAllowed(params: Record<string, unknown>): boolean {
	if (params.discover === true || typeof params.baseUrl !== "string") return false;
	try {
		const host = new URL(params.baseUrl).hostname;
		return host.endsWith(".invalid") || host === "127.0.0.1" || host === "localhost";
	} catch {
		return false;
	}
}

/** QA-only: endpoint saves keep to this machine, plus Azure resource names (no key is ever sent). */
function qaEndpointAllowed(params: Record<string, unknown>): boolean {
	const values = params.values;
	if (!values || typeof values !== "object") return false;
	return Object.entries(values).every(([field, value]) => {
		if (typeof value !== "string") return false;
		if (field === "resourceName") return params.provider === "azure-openai";
		try {
			const host = new URL(value).hostname;
			return host === "127.0.0.1" || host === "localhost";
		} catch {
			return false;
		}
	});
}
const clients = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
const encoder = new TextEncoder();
let temporary: string | undefined;
let host: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
let hostDiagnostics: { wait(timeoutMs: number): Promise<string> } | undefined;
let fixture: ModelFixture | undefined;
let gateControl: string | undefined;
let server: Bun.Server<undefined> | undefined;
let timer: Timer | undefined;
let heartbeat: Timer | undefined;
let stopping = false;
let restarting = false;
let generation = 0;
const expectedDeaths = new WeakSet<Bun.Subprocess<"pipe", "pipe", "pipe">>();
const requestedShutdowns = new WeakSet<Bun.Subprocess<"pipe", "pipe", "pipe">>();
const pendingRequests = new Set<string>();

async function stopHost(child: Bun.Subprocess<"pipe", "pipe", "pipe">) {
	if (child.exitCode !== null) return;
	const force = setTimeout(() => child.kill("SIGKILL"), 3000);
	try {
		child.kill("SIGTERM");
		await child.exited;
	} finally {
		clearTimeout(force);
	}
}

async function cleanup(graceful = false) {
	if (stopping) return;
	stopping = true;
	if (timer) clearTimeout(timer);
	if (heartbeat) clearInterval(heartbeat);
	for (const client of clients.values()) client.close();
	clients.clear();
	if (server && graceful) {
		const timeout = Promise.withResolvers<boolean>();
		const deadline = setTimeout(() => timeout.resolve(false), 1000);
		try {
			const stopped = await Promise.race([server.stop(false).then(() => true), timeout.promise]);
			if (!stopped) await server.stop(true);
		} finally {
			clearTimeout(deadline);
		}
	} else {
		await server?.stop(true);
	}
	if (host) await stopHost(host);
	await hostDiagnostics?.wait(1000);
	try {
		await fixture?.close();
	} finally {
		if (temporary) await fs.rm(temporary, { recursive: true, force: true });
	}
}

function injection(base: string) {
	// A self-contained JS source string: no browser automation closure serialization.
	return `(() => {
		if (location.origin !== ${JSON.stringify(origin)}) return;
		// Browser storage is keyed by origin only, not by this run's temporary data root, so an
		// earlier run's recovery records would reappear as "outcome unknown" cards. Clear them on
		// this run's first page load, synchronously before the app boots: its later IndexedDB open
		// queues behind the delete. Later reloads in the same run keep them for recovery QA.
		try {
			if (localStorage.getItem(${JSON.stringify(QA_RUN_MARKER)}) !== ${JSON.stringify(runId)}) {
				indexedDB.deleteDatabase(${JSON.stringify(RECOVERY_DATABASE)});
				localStorage.removeItem(${JSON.stringify(LOCAL_DRAFTS_KEY)});
				localStorage.setItem(${JSON.stringify(QA_RUN_MARKER)}, ${JSON.stringify(runId)});
			}
		} catch (error) {
			window.__qaStorageResetError = String(error);
		}
		const base = ${JSON.stringify(base)};
		const token = ${JSON.stringify(token)};
		const client = crypto.randomUUID();
		let next = 0;
		const callbacks = new Map();
		const listeners = new Map();
		let events;
		let ready;
		const dispatch = payload => {
			// QA only: keep every frame so a test can assert protocol responses.
			(window.__qaFrames = window.__qaFrames || []).push(payload);
			for (const [id, listener] of listeners) {
				if (listener.event === 'engine-frame')
					callbacks.get(listener.handler)?.({event: 'engine-frame', id, payload});
			}
		};
		const connect = () => {
			if (!ready) {
				const {promise, resolve, reject} = Promise.withResolvers();
				ready = promise;
				events = new EventSource(base + '/events?token=' + token + '&client=' + client);
				events.onopen = () => resolve();
				events.onmessage = event => dispatch(JSON.parse(event.data));
				events.onerror = () => {
					events.close();
					const error = 'QA host event connection closed; reload to reconnect';
					dispatch({type: 'fatal', error});
					reject(new Error(error));
				};
			}
			return ready;
		};
		const post = async (route, body) => {
			await connect();
			if (events.readyState !== EventSource.OPEN) throw new Error('QA event stream is not open');
			const response = await fetch(base + route + '?token=' + token + '&client=' + client, {
				method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)
			});
			if (!response.ok) throw new Error(await response.text());
			return response.json();
		};
		const remove = (event, id) => {
			const listener = listeners.get(id);
			if (listener?.event === event) {
				callbacks.delete(listener.handler);
				listeners.delete(id);
			}
		};
		window.isTauri = true;
		window.__TAURI_INTERNALS__ = {
			transformCallback(callback, once = false) {
				const id = ++next;
				callbacks.set(id, value => { if (once) callbacks.delete(id); callback(value); });
				return id;
			},
			unregisterCallback(id) { callbacks.delete(id); },
			async invoke(command, args = {}) {
				if (command === 'plugin:event|listen') {
					if (args.event !== 'engine-frame' || !callbacks.has(args.handler)) throw new Error('Forbidden QA event');
					const id = ++next;
					listeners.set(id, {event: args.event, handler: args.handler});
					try { await connect(); } catch (error) { remove(args.event, id); throw error; }
					return id;
				}
				if (command === 'plugin:event|unlisten') { remove(args.event, args.eventId); return; }
				if (command === 'select_project') return post('/select-project', {});
				if (command === 'engine_request') {
					await post('/request', args.request);
					return; // Write acknowledgment only; real responses arrive through engine-frame.
				}
				throw new Error('Forbidden QA invocation: ' + command);
			}
		};
		window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {unregisterListener: remove};
		${
			fixtureMode
				? `window.__qaFixture = {
			status: () => post('/fixture/status', {}),
			hold: () => post('/fixture/hold', {}),
			release: requestId => post('/fixture/release', {requestId}),
			gate: (sessionId, kind) => post('/fixture/gate', {sessionId, kind}),
			gates: sessionId => post('/fixture/gates', {sessionId}),
			hostStatus: sessionId => post('/fixture/host-status', {sessionId}),
			coldRestart: sessionId => post('/fixture/cold-restart', {sessionId})
		};`
				: ""
		}
		addEventListener('pagehide', () => events?.close(), {once: true});
	})();`;
}

try {
	temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-host-ui-qa-")));
	const project = path.join(temporary, "qa-project");
	await fs.mkdir(project);
	const cleanEnv = {
		PATH: "/usr/bin:/bin",
		HOME: temporary,
		TMPDIR: temporary,
		LANG: "en_US.UTF-8",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: os.devNull,
		GIT_TERMINAL_PROMPT: "0",
	};
	const isolatedGit = async (args: string[], failure: string) => {
		const git: Bun.Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn(["/usr/bin/git", ...args], {
			cwd: temporary,
			env: cleanEnv,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const gitTimeout = setTimeout(() => git.kill("SIGKILL"), 10000);
		try {
			if ((await git.exited) !== 0) throw new Error(failure);
		} finally {
			clearTimeout(gitTimeout);
		}
	};
	await isolatedGit(["init", "--quiet", project], "Isolated git init failed");
	await Bun.write(path.join(project, "qa-untracked.txt"), "Real isolated desktop QA untracked change.\n");
	// Seed a realistic catalog so the UI renders a non-trivial snapshot instead of
	// an empty workbench: three conversations, one of which is large enough that
	// its bootstrap frame crosses the 64 KiB pipe boundary. The long conversation
	// keeps a CJK-width filler on purpose: it is the sample that exercises
	// wide-character width/wrapping while still crossing that boundary.
	const dataDir = path.join(temporary, "desktop-data");
	const projectId = crypto.randomUUID();
	const seeded = [
		{ title: "Long conversation", messages: 120, filler: "가".repeat(600) },
		{ title: "Short conversation", messages: 4, filler: "short fixture text" },
		{ title: "Starred conversation", messages: 2, filler: "starred fixture text", starred: true },
	];
	const sessions = seeded.map(entry => {
		const id = crypto.randomUUID();
		const relative = `${projectId}/${id}.jsonl`;
		return {
			id,
			relative,
			entry,
			catalog: {
				id,
				sessionId: crypto.randomUUID(),
				projectId,
				title: entry.title,
				starred: entry.starred === true,
				file: relative,
			},
		};
	});
	for (const session of sessions) {
		const file = path.join(dataDir, "sessions", session.relative);
		await fs.mkdir(path.dirname(file), { recursive: true });
		// Match the SDK's transcript format: a session header followed by typed
		// message entries, so the engine loads real history instead of nothing.
		const header = {
			type: "session",
			version: 5,
			// Catalog IDs belong to the Host, not the SDK transcript identity.
			id: session.catalog.sessionId,
			timestamp: new Date(1_700_000_000_000).toISOString(),
			cwd: project,
		};
		const entries = [JSON.stringify(header)];
		for (let index = 0; index < session.entry.messages; index += 1) {
			entries.push(
				JSON.stringify({
					type: "message",
					id: `m${index}`,
					parentId: index === 0 ? null : `m${index - 1}`,
					timestamp: new Date(1_700_000_000_000 + index * 1000).toISOString(),
					message: {
						role: index % 2 === 0 ? "user" : "assistant",
						content: [
							{ type: "text", text: `[${session.entry.title}] Message ${index} ${session.entry.filler}` },
						],
						// Real assistant turns always carry usage; a fixture without it is not
						// a faithful transcript and goal accounting rejects it.
						...(index % 2 === 0
							? {}
							: {
									usage: {
										input: 10,
										output: 20,
										cacheRead: 0,
										cacheWrite: 0,
										cost: { input: 0, output: 0, total: 0 },
									},
									provider: fixtureMode ? QA_PROVIDER : "qa",
									model: fixtureMode ? QA_MODEL_IDS[0] : "fixture",
									stopReason: "stop",
								}),
					},
				}),
			);
		}
		await Bun.write(file, `${entries.join("\n")}\n`);
	}
	await Bun.write(
		path.join(dataDir, "catalog.json"),
		JSON.stringify({
			version: 1,
			projects: [{ id: projectId, name: path.basename(project), path: project }],
			sessions: sessions.map(session => session.catalog),
		}),
	);
	// QA runs against an isolated install by default so nothing touches the user's
	// state. Live mode instead uses the shared install (the product default), so a
	// real turn is driven with the same credentials and default preset as the app.
	const qaEnv: Record<string, string> = {
		...cleanEnv,
		// Shared mode must resolve the real install, so the real HOME is passed through.
		HOME: process.env.GJC_DESKTOP_QA_LIVE === "1" ? os.homedir() : cleanEnv.HOME,
		GJC_DESKTOP_DATA_DIR: dataDir,
		...(process.env.GJC_DESKTOP_QA_LIVE === "1" ? {} : { GJC_DESKTOP_ISOLATED: "1" }),
	};
	if (fixtureMode) {
		const layout = fixtureLayout(temporary);
		fixture = startModelFixture(layout.artifactPath, { initialHold, requestLimit });
		await seedFixture(layout, fixture.baseUrl, fixture.providerToken, {
			credential: onboarding ? "unregistered" : "literal",
		});
		// Commit only the edit target, so the edit demonstration shows as a modification in the
		// diff view while everything else stays untracked.
		await isolatedGit(["-C", project, "add", "--", QA_EDIT_DEMO_FILE], "Isolated git add failed");
		await isolatedGit(
			[
				"-C",
				project,
				"-c",
				"user.name=Desktop QA fixture",
				"-c",
				"user.email=qa-fixture@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"--quiet",
				"--no-verify",
				"-m",
				"TEST ONLY fixture baseline",
			],
			"Isolated git commit failed",
		);
	}
	const ownedRoot = temporary;
	const hostStatus = async (sessionId?: string) => {
		if (!fixture || !host) throw new Error("Fixture host unavailable");
		await fixture.flush();
		const snapshot = fixture.snapshot();
		return {
			testOnly: true,
			root: ownedRoot,
			dataDir,
			pid: host.pid,
			generation,
			providerBaseUrl: fixture.baseUrl,
			providerCounts: { requests: snapshot.requests.length, titleRequests: snapshot.titleRequests.length },
			...(sessionId
				? {
						session: await observeFixtureSession(
							fixtureLayout(ownedRoot),
							fixture.baseUrl,
							fixture.providerToken,
							sessionId,
							host.pid,
						),
					}
				: {}),
		};
	};
	async function launchHost() {
		if (fixture) {
			await validateFixtureEnvironment(
				fixtureEnvironment(fixtureLayout(ownedRoot), fixture.baseUrl, fixture.providerToken),
			);
			await fs.rm(fixtureLayout(ownedRoot).gateControlPath, { force: true });
		}
		if (stopping) throw new Error("QA wrapper stopping");
		host = Bun.spawn(
			[
				process.execPath,
				path.join(
					root,
					fixtureMode
						? "packages/desktop-host/test/fixtures/qa-fixture-host.ts"
						: "packages/desktop-host/src/index.ts",
				),
			],
			{
				cwd: ownedRoot,
				env: fixture ? fixtureEnvironment(fixtureLayout(ownedRoot), fixture.baseUrl, fixture.providerToken) : qaEnv,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const child = host;
		generation += 1;
		// Drain diagnostics before waiting for the backend control endpoint to start,
		// keeping a tail so a child that dies before the control endpoint exists says
		// why instead of leaving the wait to time out silently.
		const diagnostics = childDiagnostics(child.stderr, fixture ? [token, fixture.providerToken] : []);
		hostDiagnostics = diagnostics;
		if (fixture) {
			const layout = fixtureLayout(ownedRoot);
			const deadline = Date.now() + 30000;
			while (!(await Bun.file(layout.gateControlPath).exists())) {
				if (stopping || child.exitCode !== null || Date.now() >= deadline) {
					const timedOut = child.exitCode === null;
					if (timedOut) await stopHost(child);
					const childStderr = await diagnostics.wait(1000);
					throw new Error(
						`Fixture gate control did not start${timedOut ? " within 30s" : ` (backend exited ${child.exitCode})`}${childStderr ? `: ${childStderr.trim()}` : ""}`,
					);
				}
				await Bun.sleep(25);
			}
			gateControl = await readFixtureGateControl(layout);
		}
		attachHost(child, diagnostics);
	}
	await launchHost();
	server = Bun.serve<undefined>({
		hostname: "127.0.0.1",
		port: 0,
		maxRequestBodySize: MAX_FRAME_BYTES,
		idleTimeout: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const requestOrigin = request.headers.get("Origin");
			const headers = new Headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
			if (requestOrigin === origin) {
				headers.set("Access-Control-Allow-Origin", origin);
				headers.set("Vary", "Origin");
			}
			const reply = (body: string, status = 200) => new Response(body, { status, headers });
			if (url.hostname !== "127.0.0.1" || request.headers.get("host") !== `127.0.0.1:${server?.port}`)
				return reply("Forbidden host", 403);
			if (url.searchParams.get("token") !== token) return reply("Unauthorized", 401);
			if (requestOrigin !== origin && !(requestOrigin === null && url.pathname === "/bootstrap.js"))
				return reply("Forbidden origin", 403);
			const method =
				url.pathname === "/events" || url.pathname === "/bootstrap.js"
					? "GET"
					: url.pathname === "/request" ||
							url.pathname === "/select-project" ||
							(fixture &&
								[
									"/fixture/status",
									"/fixture/hold",
									"/fixture/release",
									"/fixture/gate",
									"/fixture/gates",
									"/fixture/host-status",
									"/fixture/cold-restart",
								].includes(url.pathname))
						? "POST"
						: null;
			if (!method) return reply("Not found", 404);
			if (request.method === "OPTIONS") {
				const requested =
					request.headers
						.get("Access-Control-Request-Headers")
						?.split(",")
						.map(value => value.trim().toLowerCase()) ?? [];
				if (
					requestOrigin !== origin ||
					request.headers.get("Access-Control-Request-Method") !== method ||
					requested.some(value => value !== "content-type")
				)
					return reply("Forbidden preflight", 403);
				headers.set("Access-Control-Allow-Methods", method);
				headers.set("Access-Control-Allow-Headers", "Content-Type");
				return new Response(null, { status: 204, headers });
			}
			if (request.method !== method) return reply("Method not allowed", 405);
			if (url.pathname === "/bootstrap.js") {
				headers.set("Content-Type", "text/javascript; charset=utf-8");
				return reply(injection(`http://127.0.0.1:${server?.port}`));
			}
			if (stopping || restarting || !host || host.exitCode !== null) return reply("Host unavailable", 503);
			const client = url.searchParams.get("client");
			if (!client || !/^[a-f0-9-]{36}$/.test(client)) return reply("Invalid client", 400);
			if (url.pathname === "/events") {
				if (clients.has(client) || clients.size >= 8) return reply("Event stream limit", 409);
				headers.set("Content-Type", "text/event-stream");
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						clients.set(client, controller);
						controller.enqueue(encoder.encode(": connected\n\n"));
					},
					cancel() {
						clients.delete(client);
					},
				});
				return new Response(body, { headers });
			}
			if (!clients.has(client)) return reply("Open event stream first", 409);
			if (request.headers.get("Content-Type") !== "application/json") return reply("JSON required", 415);
			try {
				const text = await request.text();
				if (encoder.encode(text).byteLength > MAX_FRAME_BYTES) return reply("Request too large", 413);
				headers.set("Content-Type", "application/json");
				if (url.pathname === "/select-project") {
					if (text !== "{}") return reply("Invalid selection request", 400);
					return reply(JSON.stringify(project));
				}
				if (fixture && url.pathname.startsWith("/fixture/")) {
					if (url.pathname === "/fixture/host-status" || url.pathname === "/fixture/cold-restart") {
						const value = JSON.parse(text) as { sessionId?: unknown };
						if (
							!value ||
							Object.keys(value).length !== 1 ||
							typeof value.sessionId !== "string" ||
							!/^[a-f0-9-]{36}$/.test(value.sessionId)
						)
							return reply("Invalid fixture session control", 400);
						if (url.pathname === "/fixture/host-status")
							return reply(JSON.stringify(await hostStatus(value.sessionId)));
						// No client roots, credentials, launch options or provider replacements are accepted.
						// The old process must be dead before its successor is created. Keep the owned provider/SSE alive.
						if (restarting || stopping) return reply("Host unavailable", 503);
						const snapshot = fixture.snapshot();
						if (
							pendingRequests.size ||
							[...snapshot.requests, ...snapshot.titleRequests].some(entry => entry.state === "held")
						)
							return reply("Settle host and provider requests before cold restart", 409);
						restarting = true;
						const previous = host;
						let killed = false;
						try {
							const before = await hostStatus(value.sessionId);
							expectedDeaths.add(previous);
							killed = true;
							previous.kill("SIGKILL");
							const exitCode = await previous.exited;
							await hostDiagnostics?.wait(1000);
							gateControl = undefined;
							await launchHost();
							return reply(
								JSON.stringify({
									before,
									after: await hostStatus(),
									terminated: { pid: previous.pid, exitCode, signal: previous.signalCode },
									requiresBootstrap: true,
								}),
							);
						} catch (error) {
							if (killed) {
								process.exitCode = 1;
								await cleanup();
							}
							throw error;
						} finally {
							restarting = false;
						}
					}
					if (url.pathname === "/fixture/gate" || url.pathname === "/fixture/gates") {
						if (!gateControl || encoder.encode(text).byteLength > 1024) return reply("Invalid gate control", 400);
						const response = await fetch(`${gateControl}${url.pathname.slice("/fixture".length)}`, {
							method: "POST",
							redirect: "error",
							signal: AbortSignal.timeout(5000),
							headers: { "Content-Type": "application/json", "X-Desktop-QA-Fixture": fixture.providerToken },
							body: text,
						});
						return reply(await response.text(), response.status);
					}
					if (url.pathname === "/fixture/status" || url.pathname === "/fixture/hold") {
						if (text !== "{}") return reply("Invalid fixture control", 400);
						if (url.pathname === "/fixture/hold") fixture.holdNext();
					} else {
						const value = JSON.parse(text);
						if (
							!value ||
							Object.keys(value).length !== 1 ||
							!Number.isSafeInteger(value.requestId) ||
							value.requestId < 1
						)
							return reply("Invalid fixture request ID", 400);
						if (!fixture.release(value.requestId)) return reply("Request is not held", 409);
					}
					await fixture.flush();
					return reply(JSON.stringify(fixture.snapshot()));
				}
				if (restarting || stopping) return reply("Host unavailable", 503);
				const envelope = parseRequest(text);
				if (!allowed.has(envelope.method)) return reply("Forbidden QA method", 403);
				if (
					fixture &&
					envelope.method === "model.set" &&
					!QA_MODEL_IDS.some(id => envelope.params.modelId === `${QA_PROVIDER}/${id}`)
				)
					return reply("Only fixture-owned models are permitted", 403);
				if (
					fixture &&
					envelope.method === "auth.setKey" &&
					(envelope.params.provider !== QA_PROVIDER || envelope.params.key !== QA_KEY)
				)
					return reply("Only the fixture-only fake credential is permitted", 403);
				if (envelope.method === "provider.custom.add" && !qaCustomProviderAllowed(envelope.params))
					return reply("Only an undiscovered test-domain or local custom provider is permitted", 403);
				if (envelope.method === "provider.endpoint.set" && !qaEndpointAllowed(envelope.params))
					return reply("Only local addresses or an Azure resource name are permitted", 403);
				if (envelope.method === "project.open" && envelope.params.path !== project)
					return reply("Only the isolated QA project may be opened", 403);
				const child = host;
				pendingRequests.add(envelope.id);
				child.stdin.write(`${JSON.stringify(envelope)}\n`);
				if (envelope.method === "shutdown") requestedShutdowns.add(child);
				await child.stdin.flush();
				return reply("null");
			} catch {
				return reply("Invalid request or unavailable host transport", 400);
			}
		},
	});
	function attachHost(
		child: Bun.Subprocess<"pipe", "pipe", "pipe">,
		diagnostics: { wait(timeoutMs: number): Promise<string> },
	) {
		let handlingHostFailure = false;
		async function handleHostFailure() {
			if (stopping || expectedDeaths.has(child) || handlingHostFailure) return;
			handlingHostFailure = true;
			try {
				await stopHost(child);
				const childStderr = fixture ? await diagnostics.wait(1000) : "";
				console.error(`Host terminated unexpectedly${childStderr ? `: ${childStderr.trim()}` : ""}`);
				process.exitCode = 1;
			} finally {
				await cleanup();
			}
		}
		const lines = readline.createInterface({ input: stream.Readable.from(child.stdout), crlfDelay: Infinity });
		const stdout = (async () => {
			for await (const line of lines) {
				if (Buffer.byteLength(line) > MAX_FRAME_BYTES) throw new Error("Host frame exceeds limit");
				const frame = JSON.parse(line) as { type?: string; id?: string };
				if (frame.type === "response" && frame.id) pendingRequests.delete(frame.id);
				const bytes = encoder.encode(`data: ${line}\n\n`);
				for (const [id, controller] of clients) {
					if ((controller.desiredSize ?? 0) < -32) {
						controller.close();
						clients.delete(id);
					} else controller.enqueue(bytes);
				}
			}
		})();
		void stdout.then(
			() => {
				if (!requestedShutdowns.has(child)) void handleHostFailure();
			},
			() => {
				void handleHostFailure();
			},
		);
		void child.exited
			.then(async code => {
				if (stopping || expectedDeaths.has(child)) return;
				if (!requestedShutdowns.has(child) || code !== 0) {
					await handleHostFailure();
					return;
				}
				const timeout = Promise.withResolvers<void>();
				const deadline = setTimeout(() => timeout.resolve(), 1000);
				try {
					await Promise.race([stdout, timeout.promise]);
				} catch {
					await handleHostFailure();
					return;
				} finally {
					clearTimeout(deadline);
					lines.close();
				}
				await cleanup(true);
			})
			.catch(() => {
				process.exitCode = 1;
			});
	}
	heartbeat = setInterval(() => {
		for (const controller of clients.values()) controller.enqueue(encoder.encode(": heartbeat\n\n"));
	}, 15000);
	const lifetimeMs = lifetimeMinutes * 60 * 1000;
	timer = setTimeout(() => {
		void cleanup();
	}, lifetimeMs);
	process.once("SIGTERM", () => {
		void cleanup();
	});
	process.once("SIGINT", () => {
		void cleanup();
	});
	process.stdout.write(
		`${JSON.stringify({
			port: server.port,
			serverUrl: `http://127.0.0.1:${server.port}`,
			token,
			bootstrapUrl: `http://127.0.0.1:${server.port}/bootstrap.js?token=${token}`,
			pid: process.pid,
			project,
			lifetimeMinutes,
			expiresAt: new Date(Date.now() + lifetimeMs).toISOString(),
			...(fixture
				? {
						mode: "test-only-model-fixture",
						modelFixture: {
							baseUrl: fixture.baseUrl,
							models: QA_MODEL_IDS.map(id => `${QA_PROVIDER}/${id}`),
							profiles: [...QA_MODEL_IDS],
							artifactPath: fixtureLayout(temporary).artifactPath,
							gateArtifactPath: fixtureLayout(temporary).gateArtifactPath,
							dataDir,
							controls: {
								status: "/fixture/status",
								hold: "/fixture/hold",
								release: "/fixture/release",
								gate: "/fixture/gate",
								gates: "/fixture/gates",
								hostStatus: "/fixture/host-status",
								coldRestart: "/fixture/cold-restart",
							},
							initialHold,
							holdBehavior: initialHold
								? "the first completion pauses after its initial SSE text until release(requestId) or abort; hold() arms the next one"
								: "completions stream to the end; hold() pauses the next completion until release(requestId)",
							requestLimit,
							onboarding,
							// A fixture-only constant, not a provider secret: the one key auth.setKey admits.
							...(onboarding ? { onboardingCredential: { provider: QA_PROVIDER, key: QA_KEY } } : {}),
							demonstrations: QA_DEMONSTRATIONS,
							editDemoFile: path.join(project, QA_EDIT_DEMO_FILE),
						},
					}
				: {}),
		})}\n`,
	);
} catch (error) {
	await cleanup();
	throw error;
}
