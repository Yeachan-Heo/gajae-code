import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliRunner, GjcCliError } from "@gajae-gateway/subsession";
import { GjcCommandQueueTimeoutError } from "../src/orchestrator/broker";
import { isDefinitiveSteerRejection } from "../src/orchestrator/persona-session";
import {
	BrokerSessionPort,
	CREATE_HOLD_BASE_MS,
	isPermanentBindFailure,
	isPermanentRefusal,
	MAX_POISONED_CREATE_ROTATIONS,
	ModelNotSelectedError,
	ModelPartiallyAppliedError,
	modelRefusalCode,
	SessionBusyStalledError,
	SessionContractError,
	SessionCreateHeldError,
	SessionRequestTimeoutError,
} from "../src/orchestrator/session-port";
import {
	RelayClosedError,
	RelayRequestTimeoutError,
	type RelayResponse,
	type TailHandle,
	TailRunner,
} from "../src/orchestrator/tail-runner";
import { BrokerAuthorityError, Store } from "../src/store";
import {
	attachTestBrokerOwnership,
	createOwnedSessionFixture,
	initializeTestBrokerAuthority,
	noRelay,
	ScriptedSessionPort,
	scriptedRelay,
} from "./session-port.fake";

let home = "";
let database: Store | undefined;

test("opt-in fake ownership records only successful binds and refuses unknown saved sessions", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-fake-ownership-"));
	database = await Store.open(join(home, "gateway.db"));
	const agentDir = join(home, "agent");
	const repo = join(home, "workspace");
	const fake = new ScriptedSessionPort({ onBind: ({ epoch }) => `owned-${epoch}` });
	const port = attachTestBrokerOwnership(database, fake, agentDir);
	expect(port).toBe(fake);
	fake.setSessionState("unknown-saved", { repo, live: false });
	await expect(port.resume({ sessionId: "unknown-saved", repo, originKey: "origin", epoch: 0 })).rejects.toBeInstanceOf(
		BrokerAuthorityError,
	);
	expect(fake.resumes).toHaveLength(0);
	await port.bind({ originKey: "origin", epoch: 0, repo });
	database!.transaction((tx) => database!.bindings.rotateEpoch(tx, "origin"));
	await port.bind({ originKey: "origin", epoch: 1, repo });
	fake.setSessionState("owned-0", { live: false });
	await port.resume({ sessionId: "owned-0", repo, originKey: "origin", epoch: 0 });
	expect(database.bindings.getSessionRecord("origin")).toMatchObject({ sessionId: "owned-1", epoch: 1 });
	const authority = initializeTestBrokerAuthority(database, agentDir);
	expect(database.bindings.assertOwnedSession("owned-0", repo, authority)).toMatchObject({
		originKey: "origin",
		epoch: 0,
	});
	const failing = attachTestBrokerOwnership(
		database,
		new ScriptedSessionPort({
			onBind: () => {
				throw new Error("fixture refused");
			},
		}),
		agentDir,
	);
	await expect(failing.bind({ originKey: "failed", epoch: 0, repo })).rejects.toThrow("fixture refused");
	expect(database.bindings.getSessionRecord("failed")).toBeUndefined();
});

afterEach(async () => {
	database?.close();
	database = undefined;
	if (home) await rm(home, { recursive: true, force: true });
	home = "";
});

async function brokerPortFixture(cli: CliRunner, instanceId = "session-port-rebind") {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-rebind-"));
	database = await Store.open(join(home, "gateway.db"));
	const agentDir = join(home, "agent");
	const authority = initializeTestBrokerAuthority(database, agentDir);
	const repo = join(home, "workspace");
	const port = new BrokerSessionPort({
		authority,
		database,
		cli,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
		sleep: async () => {},
	});
	return { port, repo, database, agentDir };
}

function createFailure(code: string, message: string) {
	return {
		exitCode: 0,
		stdout: JSON.stringify({ ok: false, error: { code, message } }),
		stderr: "",
	};
}

function createSuccess(sessionId: string) {
	return {
		exitCode: 0,
		stdout: JSON.stringify({ ok: true, result: { sessionId } }),
		stderr: "",
	};
}

test("an unknown startup model fails without poisoning create keys and can be corrected", async () => {
	let createCalls = 0;
	const createKeys: string[] = [];
	const run: CliRunner = async (args) => {
		if (args.includes("session.create")) {
			createCalls++;
			const key = args[args.indexOf("--idempotency-key") + 1] ?? "";
			createKeys.push(key);
			const input = JSON.parse(args[args.indexOf("--json-input") + 1] ?? "{}") as { modelId?: string };
			if (input.modelId === "missing/provider" && createCalls % 2 === 0)
				return {
					exitCode: 1,
					stdout: "",
					stderr: '[Uncaught Exception] Error: Model "missing/provider" not found',
				};
			if (input.modelId === "missing/provider")
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						ok: false,
						error: {
							code: "operation_failed",
							message: 'Model "missing/provider" not found',
							outcomeCertainty: "unknown",
							references: [{ kind: "idempotencyKey", value: key }],
						},
					}),
					stderr: "",
				};
			return createSuccess("corrected-model-session");
		}
		if (args.includes("inspect"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					ok: true,
					result: {
						session: { sessionId: args.at(-1), live: true, deleted: false, locator: { cwd: "/tmp/workspace" } },
					},
				}),
				stderr: "",
			};
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const { port, repo, database } = await brokerPortFixture(run);
	const originKey = "discord/dm/unknown-startup-model";

	for (let attempt = 0; attempt < MAX_POISONED_CREATE_ROTATIONS + 1; attempt++) {
		await expect(port.bind({ originKey, epoch: 0, repo, model: "missing/provider" })).rejects.toMatchObject({
			details: { code: "model_not_found", message: 'Model "missing/provider" not found' },
		});
	}
	expect(createCalls).toBe(MAX_POISONED_CREATE_ROTATIONS + 1);
	expect(new Set(createKeys).size).toBe(createKeys.length);
	expect(database.bindings.getSessionRecord(originKey)?.epoch).toBeUndefined();
	expect(database.core.metaGet(`create_rotation:${originKey}`)).toBeUndefined();

	await expect(port.bind({ originKey, epoch: 0, repo, model: "provider/valid-model" })).resolves.toMatchObject({
		sessionId: "corrected-model-session",
		epoch: 0,
	});
	expect(database.bindings.getSessionRecord(originKey)?.epoch).toBe(0);
	expect(database.core.metaGet(`create_rotation:${originKey}`)).toBe("0");
});

test("poisoned create failures stop rotating epochs at the durable per-origin cap", async () => {
	let createCalls = 0;
	const run: CliRunner = async (args) => {
		if (!args.includes("session.create")) throw new Error(`unexpected command ${args.join(" ")}`);
		createCalls++;
		return createFailure("resource_gone", "saved session no longer exists");
	};
	const { port, repo, database } = await brokerPortFixture(run);
	const originKey = "discord/dm/poisoned-cap";

	for (let epoch = 0; epoch < MAX_POISONED_CREATE_ROTATIONS; epoch++) {
		await expect(port.bind({ originKey, epoch, repo })).rejects.toMatchObject({
			details: { code: "resource_gone" },
		});
	}
	await expect(port.bind({ originKey, epoch: MAX_POISONED_CREATE_ROTATIONS, repo })).rejects.toMatchObject({
		details: { code: "resource_gone" },
	});

	expect(database.bindings.getSessionRecord(originKey)?.epoch).toBe(MAX_POISONED_CREATE_ROTATIONS);
	expect(createCalls).toBe(MAX_POISONED_CREATE_ROTATIONS * 2 + 1);
});

test("a spent rotation budget holds session.create instead of resending it on every retry", async () => {
	let createCalls = 0;
	let clock = 1_000_000;
	const run: CliRunner = async (args) => {
		if (!args.includes("session.create")) throw new Error(`unexpected command ${args.join(" ")}`);
		createCalls++;
		return createFailure("resource_gone", "saved session no longer exists");
	};
	const { repo, database } = await brokerPortFixture(run);
	const port = new BrokerSessionPort({
		authority: database.inspectBrokerAuthority().authority!,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
		now: () => clock,
		sleep: async () => {},
	});
	const originKey = "discord/dm/create-hold";
	const attempt = () =>
		port.bind({ originKey, epoch: database.bindings.getSessionRecord(originKey)?.epoch ?? 0, repo });

	for (let index = 0; index < MAX_POISONED_CREATE_ROTATIONS; index++)
		await expect(attempt()).rejects.toMatchObject({ details: { code: "resource_gone" } });
	// The create that spends the budget is the last one allowed before the hold.
	await expect(attempt()).rejects.toMatchObject({ details: { code: "resource_gone" } });
	const sentBeforeHold = createCalls;
	expect(sentBeforeHold).toBe(MAX_POISONED_CREATE_ROTATIONS * 2 + 1);

	// A gateway retrying every minute for the whole hold sends nothing.
	for (let minute = 0; minute < 4; minute++) {
		clock += 60_000;
		await expect(attempt()).rejects.toBeInstanceOf(SessionCreateHeldError);
	}
	expect(createCalls).toBe(sentBeforeHold);

	// After the hold expires one probe goes out; its failure doubles the next hold.
	clock += CREATE_HOLD_BASE_MS;
	await expect(attempt()).rejects.toMatchObject({ details: { code: "resource_gone" } });
	expect(createCalls).toBe(sentBeforeHold + 1);
	clock += CREATE_HOLD_BASE_MS + 60_000;
	await expect(attempt()).rejects.toBeInstanceOf(SessionCreateHeldError);
	expect(createCalls).toBe(sentBeforeHold + 1);

	// The hold is durable: a replacement port on the same store still sends nothing.
	const afterRestart = new BrokerSessionPort({
		authority: database.inspectBrokerAuthority().authority!,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
		now: () => clock,
		sleep: async () => {},
	});
	await expect(
		afterRestart.bind({ originKey, epoch: database.bindings.getSessionRecord(originKey)?.epoch ?? 0, repo }),
	).rejects.toBeInstanceOf(SessionCreateHeldError);
	expect(createCalls).toBe(sentBeforeHold + 1);
});

test("a successful create after a hold expires clears the hold", async () => {
	let mode: "fail" | "success" = "fail";
	let clock = 5_000_000;
	const run: CliRunner = async (args) => {
		if (!args.includes("session.create")) throw new Error(`unexpected command ${args.join(" ")}`);
		return mode === "fail"
			? createFailure("resource_gone", "saved session no longer exists")
			: createSuccess("recovered-after-hold");
	};
	const { repo, database } = await brokerPortFixture(run);
	const port = new BrokerSessionPort({
		authority: database.inspectBrokerAuthority().authority!,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
		now: () => clock,
		sleep: async () => {},
	});
	const originKey = "discord/dm/hold-clears";
	const attempt = () =>
		port.bind({ originKey, epoch: database.bindings.getSessionRecord(originKey)?.epoch ?? 0, repo });
	for (let index = 0; index <= MAX_POISONED_CREATE_ROTATIONS; index++)
		await expect(attempt()).rejects.toMatchObject({ details: { code: "resource_gone" } });
	await expect(attempt()).rejects.toBeInstanceOf(SessionCreateHeldError);

	mode = "success";
	clock += CREATE_HOLD_BASE_MS + 1;
	await expect(attempt()).resolves.toMatchObject({ sessionId: "recovered-after-hold" });
	expect(database.core.metaGet(`create_hold:${originKey}`)).toBeUndefined();
	await expect(attempt()).resolves.toMatchObject({ sessionId: "recovered-after-hold" });
});

test("a successful owned binding clears the poisoned-create rotation budget", async () => {
	let mode: "fail" | "success" = "fail";
	let inspectGone = false;
	const run: CliRunner = async (args) => {
		if (args.includes("session.create")) {
			return mode === "fail"
				? createFailure("resource_gone", "saved session no longer exists")
				: createSuccess("recovered-binding");
		}
		if (args.includes("inspect")) {
			return inspectGone
				? createFailure("session_unavailable", "session is no longer indexed")
				: {
						exitCode: 0,
						stdout: JSON.stringify({
							ok: true,
							result: { session: { sessionId: args.at(-1), live: true } },
						}),
						stderr: "",
					};
		}
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const { port, repo, database } = await brokerPortFixture(run);
	const originKey = "discord/dm/poisoned-reset";

	for (let epoch = 0; epoch < MAX_POISONED_CREATE_ROTATIONS; epoch++) {
		await expect(port.bind({ originKey, epoch, repo })).rejects.toMatchObject({
			details: { code: "resource_gone" },
		});
	}
	expect(database.core.metaGet(`create_rotation:${originKey}`)).toBe(String(MAX_POISONED_CREATE_ROTATIONS));

	mode = "success";
	await expect(port.bind({ originKey, epoch: MAX_POISONED_CREATE_ROTATIONS, repo })).resolves.toMatchObject({
		sessionId: "recovered-binding",
	});
	expect(database.core.metaGet(`create_rotation:${originKey}`)).toBe("0");

	mode = "fail";
	inspectGone = true;
	await expect(port.bind({ originKey, epoch: MAX_POISONED_CREATE_ROTATIONS, repo })).rejects.toMatchObject({
		details: { code: "resource_gone" },
	});
	expect(database.bindings.getSessionRecord(originKey)?.epoch).toBe(MAX_POISONED_CREATE_ROTATIONS + 2);
	expect(database.core.metaGet(`create_rotation:${originKey}`)).toBe("1");
});

test("poisoned-create rotation counts survive replacement SessionPort instances", async () => {
	let createCalls = 0;
	const run: CliRunner = async (args) => {
		if (!args.includes("session.create")) throw new Error(`unexpected command ${args.join(" ")}`);
		createCalls++;
		return createFailure("resource_gone", "saved session no longer exists");
	};
	const fixture = await brokerPortFixture(run);
	const originKey = "discord/dm/durable-rotation";

	for (let epoch = 0; epoch < 2; epoch++) {
		await expect(fixture.port.bind({ originKey, epoch, repo: fixture.repo })).rejects.toMatchObject({
			details: { code: "resource_gone" },
		});
	}
	expect(fixture.database.core.metaGet(`create_rotation:${originKey}`)).toBe("2");

	const afterRestart = new BrokerSessionPort({
		authority: fixture.database.inspectBrokerAuthority().authority!,
		database: fixture.database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo: fixture.repo }),
		sleep: async () => {},
	});
	await expect(afterRestart.bind({ originKey, epoch: 2, repo: fixture.repo })).rejects.toMatchObject({
		details: { code: "resource_gone" },
	});
	await expect(afterRestart.bind({ originKey, epoch: 3, repo: fixture.repo })).rejects.toMatchObject({
		details: { code: "resource_gone" },
	});

	expect(fixture.database.bindings.getSessionRecord(originKey)?.epoch).toBe(MAX_POISONED_CREATE_ROTATIONS);
	expect(fixture.database.core.metaGet(`create_rotation:${originKey}`)).toBe(String(MAX_POISONED_CREATE_ROTATIONS));
	expect(createCalls).toBe(MAX_POISONED_CREATE_ROTATIONS * 2 + 1);
});

test("concurrent equivalent binds share one non-rebindable session.create request", async () => {
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	let createCalls = 0;
	const run: CliRunner = async (args) => {
		if (!args.includes("session.create")) throw new Error(`unexpected command ${args.join(" ")}`);
		createCalls++;
		started.resolve();
		await gate.promise;
		return createFailure("invalid_params", "caller input is invalid");
	};
	const { port, repo, database } = await brokerPortFixture(run);
	const input = { originKey: "discord/dm/concurrent-bind", epoch: 0, repo };
	const first = port.bind(input);
	const second = port.bind(input);
	await started.promise;
	expect(createCalls).toBe(1);
	gate.resolve();
	const results = await Promise.allSettled([first, second]);

	expect(results.every((result) => result.status === "rejected")).toBe(true);
	expect(createCalls).toBe(1);
	expect(database.bindings.getSessionRecord(input.originKey)).toBeUndefined();
});

test("a message that resembles a poisoned key does not rotate for a non-rebindable code", async () => {
	let createCalls = 0;
	const run: CliRunner = async (args) => {
		if (!args.includes("session.create")) throw new Error(`unexpected command ${args.join(" ")}`);
		createCalls++;
		return createFailure("invalid_params", "session endpoint record is gone");
	};
	const { port, repo, database } = await brokerPortFixture(run);
	const originKey = "discord/dm/non-rebindable-lookalike";

	await expect(port.bind({ originKey, epoch: 0, repo })).rejects.toMatchObject({
		details: { code: "invalid_params" },
	});
	expect(createCalls).toBe(1);
	expect(database.bindings.getSessionRecord(originKey)).toBeUndefined();
});

test("session.create diagnostics are sanitized before failures reach callers", async () => {
	const secret = "sk-live-session-port-never-log-this";
	const run: CliRunner = async (args) => {
		if (!args.includes("session.create")) throw new Error(`unexpected command ${args.join(" ")}`);
		return createFailure("invalid_params", `Authorization: Bearer ${secret}; api_key=${secret}`);
	};
	const { port, repo } = await brokerPortFixture(run);
	const failure = await port
		.bind({ originKey: "discord/dm/redacted-bind", epoch: 0, repo })
		.catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(GjcCliError);
	expect(String((failure as Error).message)).not.toContain(secret);
	expect(JSON.stringify((failure as GjcCliError).details)).not.toContain(secret);
	expect((failure as GjcCliError).details).toMatchObject({ code: "invalid_params" });
});

test("a binding recorded under a symlinked workspace stays owned when the runtime asks with the resolved path", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-symlink-repo-"));
	database = await Store.open(join(home, "gateway.db"));
	const agentDir = join(home, "agent");
	const real = join(home, "real-workspace");
	const link = join(home, "workspace");
	await mkdir(real);
	await symlink(real, link);
	const authority = initializeTestBrokerAuthority(database, agentDir);
	// Provenance written before the workspace was canonicalized names the link.
	await createOwnedSessionFixture(database, authority, {
		sessionId: "legacy-link",
		originKey: "origin",
		epoch: 0,
		repo: link,
	});

	expect(database.bindings.assertOwnedSession("legacy-link", real, authority)).toMatchObject({ originKey: "origin" });
	expect(database.bindings.assertOwnedSession("legacy-link", link, authority)).toMatchObject({ originKey: "origin" });

	// A different directory is still refused.
	const other = join(home, "other");
	await mkdir(other);
	const db = database;
	expect(() => db.bindings.assertOwnedSession("legacy-link", other, authority)).toThrow(BrokerAuthorityError);
});

test("failed-turn evidence comes from the owned shared session file without exposing provider text", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-failure-"));
	database = await Store.open(join(home, "gateway.db"));
	const repo = join(home, "workspace");
	const agentDir = join(home, "agent");
	const authority = initializeTestBrokerAuthority(database, agentDir);
	const bucket = join(agentDir, "sessions", "bucket");
	await mkdir(repo);
	await mkdir(bucket, { recursive: true });
	const sessionId = "failed-session";
	await createOwnedSessionFixture(database, authority, { sessionId, originKey: "failure-evidence", epoch: 0, repo });
	const startedAtMs = Date.now();
	const rows = [
		{ type: "session", version: 5, id: sessionId, cwd: repo, timestamp: new Date(startedAtMs - 100).toISOString() },
		{
			type: "message",
			id: "user",
			parentId: null,
			timestamp: new Date(startedAtMs).toISOString(),
			message: { role: "user", timestamp: startedAtMs, content: [{ type: "text", text: "hello" }] },
		},
		{
			type: "message",
			id: "error",
			parentId: "user",
			timestamp: new Date(startedAtMs + 20).toISOString(),
			message: {
				role: "assistant",
				timestamp: startedAtMs + 1,
				content: [],
				stopReason: "error",
				errorStatus: 400,
				errorMessage: "400 Unknown parameter: 'input[1].status'.\nraw-http-request=/private/request.json",
			},
		},
	];
	await writeFile(join(bucket, `now_${sessionId}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
	const run: CliRunner = async () => {
		throw new Error("Failure evidence must not start an SDK operation");
	};
	const options = {
		database,
		authority,
		cli: run,
		instanceId: "evidence",
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	};
	const port = new BrokerSessionPort(options);
	const input = { sessionId, repo, startedAtMs, terminalAtMs: startedAtMs + 30 };
	expect(await port.failedTurnEvidence(input)).toEqual({ reason: "unsupported_input_status" });
	await expect(port.failedTurnEvidence({ ...input, sessionId: "foreign-session" })).rejects.toBeInstanceOf(
		BrokerAuthorityError,
	);
	await expect(port.failedTurnEvidence({ ...input, repo: join(home, "other-repo") })).rejects.toBeInstanceOf(
		BrokerAuthorityError,
	);
});

test("AC-K rendered SDK prompt is notice + blank line + task; broker SessionPort preserves op-ref, model, terminal status, and transcript", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		if (args.includes("session.create"))
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { sessionId: "sdk-1" } }), stderr: "" };
		if (args.includes("model.profile.set"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({ ok: true, result: { changed: false, id: "gpt-heavy" } }),
				stderr: "",
			};
		if (args.includes("model.set"))
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { changed: true } }), stderr: "" };
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	// The turn is submitted and observed on the session's own relay: the prompt
	// goes down as turn.prompt, the terminal status comes back as turn.result.
	const relay = scriptedRelay((request) => {
		if (request.operation === "turn.prompt")
			return {
				ok: true,
				result: { commandId: "cmd-1", turnId: "turn-1", accepted: true, clientRef: request.input.clientRef },
			};
		if (request.operation === "turn.result")
			return {
				ok: true,
				result: {
					kind: "prompt",
					status: "terminal_ok",
					clientRef: request.input.clientRef,
					outcome: { kind: "stopped", reason: "end_turn", provenance: "agent_end" },
				},
			};
		if (request.operation === "session.last_assistant")
			return { ok: true, page: { items: ["finished body"], complete: true } };
		return { ok: false, error: { code: "unsupported_operation" } };
	});
	const tailRunner = new TailRunner({ stream: relay.spawn, repo: join(home, "workspace"), stallTimeoutMs: 1_000 });
	const port = new BrokerSessionPort({
		authority,
		database,
		cli: run,
		tailRunner,
	});
	port.setStallTimeoutMs(5_000);
	expect(tailRunner.stallTimeoutMs).toBe(5_000);
	const binding = await port.bind({
		originKey: "work/task/a",
		epoch: 0,
		repo: "/tmp/repo",
		codingRegister: true,
		model: { preset: "gpt-heavy" },
	});
	const profileReceipt = await port.setModel({
		sessionId: binding.sessionId,
		repo: "/tmp/repo",
		selection: { preset: "gpt-heavy" },
	});
	expect(profileReceipt).toEqual({ changed: false });
	const result = await port.request({
		sessionId: binding.sessionId,
		repo: "/tmp/repo",
		text: "implement it",
		systemPreamble: "trusted bootstrap",
		model: { preset: "coding" },
		opRef: "gw-work-1",
		pollMs: 0,
	});

	expect(binding.sessionId).toBe("sdk-1");
	expect(result.assistant.text).toBe("finished body");
	expect(calls[0]).toEqual(
		expect.arrayContaining(["sdk", "session", "raw", "global", "--op", "session.create", "--idempotency-key"]),
	);
	const create = calls.find((args) => args.includes("session.create"))!;
	const createInput = JSON.parse(create[create.indexOf("--json-input") + 1]!) as Record<string, unknown>;
	expect(createInput).toMatchObject({ cwd: "/tmp/repo", modelPreset: "gpt-heavy" });
	expect(binding.startupModelApplied).toBe(true);
	expect(result.receipt).toMatchObject({ operationRef: "gw-work-1", commandId: "cmd-1", turnId: "turn-1" });
	expect(relay.requests[0]).toEqual({
		type: "control_request",
		operation: "turn.prompt",
		input: { text: "trusted bootstrap\n\nimplement it", clientRef: "gw-work-1" },
	});
	expect(relay.requests[1]).toEqual({
		type: "query_request",
		operation: "turn.result",
		input: { kind: "prompt", clientRef: "gw-work-1" },
	});
	expect(calls.some((args) => args.includes("send") || args.includes("tail") || args.includes("status"))).toBe(false);
	expect(calls.find((args) => args.includes("model.profile.set"))).toEqual(
		expect.arrayContaining(["raw", "control", "sdk-1", "--op", "model.profile.set"]),
	);
	// The final read rides the request's own relay; no CLI query is spawned for it.
	expect(relay.requests[2]).toEqual({ type: "query_request", operation: "session.last_assistant", input: {} });
	expect(calls.some((args) => args.includes("session.last_assistant"))).toBe(false);
	// The relay is closed once the request settles.
	expect(relay.streams).toHaveLength(1);
	expect(relay.streams[0]!.closed).toBe(true);
});

for (const [name, row] of [
	["is flagged ambiguous", { sessionId: "cold-session", ambiguous: true }],
	["names another session", { sessionId: "other-session" }],
] as const) {
	test(`a cold create keeps waiting on a dead inspect row that ${name}`, async () => {
		home = await mkdtemp(join(tmpdir(), "gajaeway-session-cold-ready-"));
		database = await Store.open(join(home, "gateway.db"));
		const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
		const repo = join(home, "workspace");
		let inspects = 0;
		const run: CliRunner = async (args) => {
			if (args.includes("session.create")) return createSuccess("cold-session");
			if (!args.includes("inspect")) throw new Error(`unexpected command ${args.join(" ")}`);
			const session = ++inspects === 1 ? { ...row, live: false } : { sessionId: "cold-session", live: true };
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { session } }), stderr: "" };
		};
		const polled = Promise.withResolvers<void>();
		const nextPoll = Promise.withResolvers<void>();
		const port = new BrokerSessionPort({
			authority,
			database,
			cli: run,
			tailRunner: new TailRunner({ stream: noRelay, repo }),
			sleep: async () => {
				polled.resolve();
				await nextPoll.promise;
			},
		});
		let bound = false;
		const binding = port.bind({ originKey: "discord/dm/cold-ready", epoch: 0, repo }).then((result) => {
			bound = true;
			return result;
		});

		// The first answer does not say the new session is live, so bind is still waiting to ask again.
		await Promise.race([polled.promise, binding]);
		expect(inspects).toBe(1);
		expect(bound).toBe(false);

		nextPoll.resolve();
		await expect(binding).resolves.toMatchObject({ sessionId: "cold-session", epoch: 0 });
		expect(inspects).toBe(2);
	});
}

test("model thinking suffix is applied on create and explicit model changes", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-thinking-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const repo = join(home, "workspace");
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		if (args.includes("session.create"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({ ok: true, result: { sessionId: "thinking-session" } }),
				stderr: "",
			};
		if (args.includes("inspect"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({ ok: true, result: { session: { sessionId: "thinking-session", live: true } } }),
				stderr: "",
			};
		if (args.includes("thinking.set"))
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { changed: true } }), stderr: "" };
		if (args.includes("model.set"))
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { changed: false } }), stderr: "" };
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const port = new BrokerSessionPort({
		authority,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	const binding = await port.bind({
		originKey: "discord/dm/thinking",
		epoch: 0,
		repo,
		model: "anthropic/claude-opus-5-5:xhigh",
	});
	await expect(
		port.setModel({
			sessionId: binding.sessionId,
			repo,
			selection: "openai-codex/gpt-5.5:high",
		}),
	).resolves.toEqual({ changed: true });

	const create = calls.find((args) => args.includes("session.create"))!;
	const createInput = JSON.parse(create[create.indexOf("--json-input") + 1]!) as Record<string, unknown>;
	expect(createInput).toMatchObject({ cwd: repo, modelId: "anthropic/claude-opus-5-5" });
	const controlInputs = calls
		.filter((args) => args.includes("--op") && args.includes("--json-input") && !args.includes("session.create"))
		.map((args) => ({
			operation: args[args.indexOf("--op") + 1],
			input: JSON.parse(args[args.indexOf("--json-input") + 1]!) as Record<string, unknown>,
		}));
	expect(controlInputs).toEqual([
		{ operation: "thinking.set", input: { level: "xhigh" } },
		{ operation: "model.set", input: { id: "openai-codex/gpt-5.5" } },
		{ operation: "thinking.set", input: { level: "high" } },
	]);
	expect(calls.findIndex((args) => args.includes("inspect"))).toBeLessThan(
		calls.findIndex((args) => args.includes("thinking.set")),
	);
});

test("control setters without a boolean changed receipt throw SessionContractError with fixed text", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-contract-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const repo = join(home, "workspace");
	const malformed = new Set<string>();
	const run: CliRunner = async (args) => {
		if (args.includes("session.create"))
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { sessionId: "contract-1" } }), stderr: "" };
		for (const op of ["model.profile.set", "model.set", "thinking.set", "service_tier.set"])
			if (args.includes(op)) {
				const changed = malformed.has(op) ? "yes" : false;
				return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { changed } }), stderr: "" };
			}
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const port = new BrokerSessionPort({
		authority,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	const binding = await port.bind({ originKey: "discord/dm/contract", epoch: 0, repo });
	const target = { sessionId: binding.sessionId, repo };
	const cases: Array<[string, () => Promise<unknown>]> = [
		["model.profile.set", () => port.setModel({ ...target, selection: { preset: "gpt-heavy" } })],
		["model.set", () => port.setModel({ ...target, selection: "openai-codex/gpt-5.5" })],
		["thinking.set", () => port.setModel({ ...target, selection: "openai-codex/gpt-5.5:high" })],
		["service_tier.set", () => port.setServiceTier({ ...target, tier: "default" })],
	];
	for (const [op, call] of cases) {
		malformed.clear();
		malformed.add(op);
		const error = await call().then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(SessionContractError);
		expect((error as Error).message).toBe(`${op} succeeded without a changed receipt`);
	}
});

test("broker SessionPort reuses the durable epoch binding and does not recreate a session", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		if (args.includes("inspect"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					ok: true,
					result: {
						session: {
							sessionId: "sdk-1",
							live: true,
							deleted: false,
							locator: { cwd: "/tmp/repo", worktreeRoot: "/tmp/repo" },
						},
					},
				}),
				stderr: "",
			};
		return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { sessionId: "sdk-1" } }), stderr: "" };
	};
	const port = new BrokerSessionPort({
		authority,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo: "/tmp/repo" }),
	});
	await port.bind({ originKey: "discord/channel/c", epoch: 2, repo: "/tmp/repo" });
	await port.bind({ originKey: "discord/channel/c", epoch: 2, repo: "/tmp/repo" });
	expect(calls.filter((args) => args.includes("session.create"))).toHaveLength(1);
});

test("broker SessionPort rebinds a saved binding on an explicit session_unavailable envelope", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-public-error-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const repo = join(home, "workspace");
	const calls: string[][] = [];
	const publicFailure = {
		ok: false,
		error: {
			code: "session_unavailable",
			message: "SDK session saved-1 is unavailable through the session Router.",
		},
	};
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		if (args.includes("inspect") && args.includes("saved-1"))
			return { exitCode: 1, stdout: JSON.stringify(publicFailure), stderr: "" };
		if (args.includes("session.create"))
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { sessionId: "fresh-1" } }), stderr: "" };
		if (args.includes("inspect") && args.includes("fresh-1"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({ ok: true, result: { session: { sessionId: "fresh-1", live: true } } }),
				stderr: "",
			};
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	await createOwnedSessionFixture(database, authority, {
		sessionId: "saved-1",
		repo,
		originKey: "public-session-gone",
		epoch: 0,
	});
	const port = new BrokerSessionPort({
		authority,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	await expect(port.bind({ originKey: "public-session-gone", epoch: 0, repo })).resolves.toMatchObject({
		sessionId: "fresh-1",
		epoch: 1,
	});
	expect(calls.filter((args) => args.includes("session.create"))).toHaveLength(1);
});

test("generic inspect errors preserve saved authority and do not trigger a replacement session", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-generic-error-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const repo = join(home, "workspace");
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		return {
			exitCode: 1,
			stdout: JSON.stringify({
				ok: false,
				error: { code: "operation_failed", message: "The requested operation failed." },
			}),
			stderr: "",
		};
	};
	await createOwnedSessionFixture(database, authority, {
		sessionId: "saved-1",
		repo,
		originKey: "generic-inspect-error",
		epoch: 0,
	});
	const port = new BrokerSessionPort({
		authority,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	await expect(port.bind({ originKey: "generic-inspect-error", epoch: 0, repo })).resolves.toMatchObject({
		sessionId: "saved-1",
		epoch: 0,
	});
	expect(calls).toHaveLength(1);
	expect(database.bindings.getSessionRecord("generic-inspect-error")).toMatchObject({ sessionId: "saved-1", epoch: 0 });
});

test("structured nonzero session failures survive normalization at the global lifecycle route", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-envelope-error-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const repo = join(home, "workspace");
	const publicFailure = {
		ok: false,
		error: {
			code: "session_unavailable",
			message: "SDK session saved-1 is unavailable through the session Router.",
		},
	};
	const calls: string[][] = [];
	const port = new BrokerSessionPort({
		authority,
		database,
		cli: async (args) => {
			calls.push([...args]);
			return { exitCode: 1, stdout: JSON.stringify(publicFailure), stderr: "" };
		},
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	await createOwnedSessionFixture(database, authority, {
		sessionId: "saved-1",
		repo,
		originKey: "global-close-error",
		epoch: 0,
	});
	await expect(port.close({ sessionId: "saved-1", repo })).rejects.toMatchObject({
		name: "GjcCliError",
		details: publicFailure.error,
	});
	expect(calls).toHaveLength(1);
	expect(calls[0]).toEqual(expect.arrayContaining(["raw", "global", "--op", "session.close"]));
});

/** A closed saved session under a broker port whose fake CLI answers resume with `onResume`. */
async function resumeHarness(options: {
	onResume: (args: string[]) => { exitCode: number; stdout: string };
	transcript?: boolean;
}) {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	const db = await Store.open(join(home, "gateway.db"));
	database = db;
	const agentDir = join(home, "agent");
	const authority = initializeTestBrokerAuthority(db, agentDir);
	const repo = join(home, "workspace");
	const state = { live: false, host: "darwin:1790891855:142007" };
	let transcript: string | undefined;
	if (options.transcript !== false) {
		const bucket = join(agentDir, "sessions", "v2-scope");
		await mkdir(bucket, { recursive: true });
		await writeFile(join(bucket, "2026-10-01T18-53-35-512Z_saved-1.jsonl"), "{}\n");
		transcript = join(await realpath(bucket), "2026-10-01T18-53-35-512Z_saved-1.jsonl");
	}
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		if (args.includes("inspect"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					ok: true,
					result: {
						session: {
							sessionId: "saved-1",
							locator: { cwd: repo, worktreeRoot: null, stateRoot: join(repo, ".gjc/state") },
							live: state.live,
							deleted: false,
							hostIncarnation: state.host,
						},
					},
				}),
				stderr: "",
			};
		if (args.includes("session.resume")) return { ...options.onResume([...args]), stderr: "" };
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const port = new BrokerSessionPort({
		authority,
		database: db,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	await createOwnedSessionFixture(db, authority, {
		sessionId: "saved-1",
		repo,
		originKey: "discord/channel/c",
		epoch: 3,
	});
	return {
		port,
		calls,
		state,
		repo,
		transcript,
		target: { sessionId: "saved-1", repo, originKey: "discord/channel/c", epoch: 3 },
		resumeCalls: () => calls.filter((args) => args.includes("session.resume")),
	};
}

const OUTCOME_UNKNOWN = {
	exitCode: 1,
	stdout: JSON.stringify({
		schema: "gjc.command-error",
		version: 1,
		ok: false,
		error: { code: "operation_failed", message: "The operation failed. Its outcome could not be established." },
	}),
};

test("가8: resume is the global lifecycle op with the saved transcript, the binding's workspace and a per-host idempotency key", async () => {
	const h = await resumeHarness({
		onResume: () => {
			h.state.live = true;
			h.state.host = "darwin:1790901511:239036";
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, operation: "session.resume", result: {} }) };
		},
	});
	await expect(h.port.resume(h.target)).resolves.toEqual(h.target);
	expect(h.resumeCalls()).toHaveLength(1);
	const args = h.resumeCalls()[0]!;
	expect(args.slice(0, 8)).toEqual([
		"sdk",
		"session",
		"raw",
		"global",
		"--op",
		"session.resume",
		"--idempotency-key",
		"gw-resume-saved-1-3-darwin:1790891855:142007",
	]);
	expect(args[8]).toBe("--json-input");
	expect(JSON.parse(args[9]!)).toEqual({
		sessionId: "saved-1",
		sessionPath: h.transcript,
		cwd: h.repo,
		readinessTimeoutMs: 60_000,
	});
	expect(args).not.toContain("control");

	// That host closes too: the next resume is a new attempt under a new key.
	h.state.live = false;
	await expect(h.port.resume(h.target)).resolves.toEqual(h.target);
	expect(h.resumeCalls()[1]).toContain("gw-resume-saved-1-3-darwin:1790901511:239036");
});

test("가8: a broker invalid_input refusal fails resume (caller rebinds) without trusting inspect", async () => {
	const h = await resumeHarness({
		onResume: () => ({
			exitCode: 1,
			stdout: JSON.stringify({
				ok: false,
				error: { code: "invalid_input", message: "Saved saved session does not match the requested workspace." },
			}),
		}),
	});
	await expect(h.port.resume(h.target)).rejects.toThrow("invalid_input");
	expect(h.calls.filter((args) => args.includes("inspect"))).toHaveLength(1);
});

test("가8: an outcome-unknown resume is settled by inspect - still closed fails, live counts as resumed", async () => {
	const closed = await resumeHarness({ onResume: () => OUTCOME_UNKNOWN });
	await expect(closed.port.resume(closed.target)).rejects.toThrow("operation_failed");
	expect(closed.calls.filter((args) => args.includes("inspect"))).toHaveLength(2);
	database?.close();
	database = undefined;
	await rm(home, { recursive: true, force: true });

	const restored = await resumeHarness({
		onResume: () => {
			restored.state.live = true;
			return OUTCOME_UNKNOWN;
		},
	});
	await expect(restored.port.resume(restored.target)).resolves.toEqual(restored.target);
});

test("가8: no unique saved transcript means no resume request at all", async () => {
	const h = await resumeHarness({ transcript: false, onResume: () => OUTCOME_UNKNOWN });
	await expect(h.port.resume(h.target)).rejects.toThrow("no unique saved transcript");
	expect(h.resumeCalls()).toHaveLength(0);
});

test("가8: broker SessionPort resumes a gjc >= 0.16 session whose locator has only cwd, and refuses deleted or foreign ones", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database!, join(home, "agent"));
	const repo = join(home, "workspace");
	await mkdir(join(home, "agent", "sessions", "v2-scope"), { recursive: true });
	await writeFile(join(home, "agent", "sessions", "v2-scope", "2026-10-01T00-00-00-000Z_saved-1.jsonl"), "{}\n");
	const state = { live: false, deleted: false, cwd: repo };
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		if (args.includes("inspect"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					ok: true,
					result: {
						version: 2,
						source: "broker",
						session: {
							sessionId: "saved-1",
							locator: { cwd: state.cwd, worktreeRoot: null, stateRoot: join(state.cwd, ".gjc/state") },
							live: state.live,
							deleted: state.deleted,
						},
					},
				}),
				stderr: "",
			};
		if (args.includes("session.resume")) {
			state.live = true;
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { resumed: true } }), stderr: "" };
		}
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const port = new BrokerSessionPort({
		authority,
		database: database!,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	await createOwnedSessionFixture(database!, authority, {
		sessionId: "saved-1",
		repo,
		originKey: "discord/channel/c",
		epoch: 3,
	});
	const target = { sessionId: "saved-1", repo, originKey: "discord/channel/c", epoch: 3 };
	expect(await port.liveness(target)).toMatchObject({ live: false, disowned: false, workspace: repo });
	await expect(port.resume(target)).resolves.toEqual({
		sessionId: "saved-1",
		repo,
		originKey: "discord/channel/c",
		epoch: 3,
	});
	expect(calls.filter((args) => args.includes("session.resume"))).toHaveLength(1);

	state.live = false;
	state.deleted = true;
	await expect(port.resume(target)).rejects.toThrow("saved authority is unavailable");
	state.deleted = false;
	state.cwd = join(home, "elsewhere");
	await expect(port.resume(target)).rejects.toThrow("saved authority is unavailable");
	expect(calls.filter((args) => args.includes("session.resume"))).toHaveLength(1);
});

test("broker SessionPort preserves a structured client-ref conflict emitted with a non-zero CLI status", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const run: CliRunner = async (args) => {
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const relay = scriptedRelay(() => ({ ok: false, error: { code: "client_ref_conflict", message: "already used" } }));
	const port = new BrokerSessionPort({
		authority,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: relay.spawn, repo: join(home, "workspace") }),
	});
	await createOwnedSessionFixture(database, authority, {
		sessionId: "sdk-1",
		repo: join(home, "workspace"),
		originKey: "work/conflict",
		epoch: 0,
	});
	await expect(
		port.send({ sessionId: "sdk-1", repo: join(home, "workspace"), text: "duplicate", opRef: "gw-work-1" }),
	).rejects.toMatchObject({
		name: "OpRefRejectedError",
		code: "client_ref_conflict",
	});
});

test("broker SessionPort does not retry a terminal-uncertain lifecycle create", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	let createCalls = 0;
	const createKeys: string[] = [];
	const sleeps: number[] = [];
	const run: CliRunner = async (args) => {
		if (!args.includes("session.create")) throw new Error(`unexpected command ${args.join(" ")}`);
		createKeys.push(args[args.indexOf("--idempotency-key") + 1]!);
		createCalls++;
		return {
			exitCode: 1,
			stdout: JSON.stringify({ ok: false, error: { code: "terminal_uncertain", message: "startup pending" } }),
			stderr: "",
		};
	};
	const port = new BrokerSessionPort({
		authority,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo: join(home, "workspace") }),
		sleep: async (milliseconds) => {
			sleeps.push(milliseconds);
		},
	});
	await expect(
		port.bind({
			originKey: "loopback/loopback/retry",
			epoch: 0,
			repo: join(home, "workspace"),
			epochRecovery: false,
		}),
	).rejects.toMatchObject({ details: { code: "terminal_uncertain" } });
	expect(createCalls).toBe(1);
	expect(createKeys).toHaveLength(1);
	expect(createKeys[0]).toMatch(/^gw-bind-[0-9a-f-]{36}$/);
	expect(sleeps).toEqual([]);
});

test("bind rebinds a persisted live-false session instead of handing a dead monitor endpoint to request", async () => {
	const { mkdtemp, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { Store } = await import("../src/store");
	const { BrokerSessionPort } = await import("../src/orchestrator/session-port");
	const { TailRunner } = await import("../src/orchestrator/tail-runner");
	const home = await mkdtemp(join(tmpdir(), "gajaeway-bind-dead-"));
	const database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	try {
		const repo = join(home, "workspace");
		await createOwnedSessionFixture(database, authority, {
			sessionId: "dead-session",
			repo,
			originKey: "monitor/eventtype/x",
			epoch: 1,
		});
		const commands: string[][] = [];
		const cli = async (args: readonly string[]) => {
			commands.push([...args]);
			if (args.includes("inspect") && args.includes("dead-session"))
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						ok: true,
						result: { session: { sessionId: "dead-session", repo, live: false, deleted: false } },
					}),
					stderr: "",
				};
			if (args.includes("session.create"))
				return {
					exitCode: 0,
					stdout: JSON.stringify({ ok: true, result: { sessionId: "fresh-session" } }),
					stderr: "",
				};
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: "" };
		};
		const port = new BrokerSessionPort({
			authority,
			database,
			cli,
			tailRunner: new TailRunner({ stream: noRelay, repo }),
		});
		const binding = await port.bind({ originKey: "monitor/eventtype/x", epoch: 1, repo });
		expect(binding.sessionId).toBe("fresh-session");
		expect(binding.epoch).toBe(2);
		expect(database.bindings.getSessionRecord("monitor/eventtype/x")).toMatchObject({
			epoch: 2,
			sessionId: "fresh-session",
		});
	} finally {
		database.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("a recovered answer is the full body, never the 500-character summary", async () => {
	const home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-body-"));
	const database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const body = `${"가".repeat(700)} 끝.`;
	const run: CliRunner = async (args) => {
		if (args.includes("transcript.list"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					page: {
						items: [
							// The host ships both: textSummary is body.slice(0, 500).
							{ role: "assistant", ts: new Date().toISOString(), textSummary: body.slice(0, 500), body },
						],
						complete: true,
					},
				}),
				stderr: "",
			};
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const tailRunner = new TailRunner({ stream: noRelay, repo: join(home, "workspace"), stallTimeoutMs: 1_000 });
	const port = new BrokerSessionPort({ database, authority, cli: run, tailRunner });
	try {
		await createOwnedSessionFixture(database, authority, {
			sessionId: "11111111-2222-3333-4444-555555555555",
			repo: join(home, "workspace"),
			originKey: "work/body",
			epoch: 0,
		});
		const recovered = await port.fetchAssistantSince({
			sessionId: "11111111-2222-3333-4444-555555555555",
			repo: join(home, "workspace"),
			notBeforeMs: Date.now() - 60_000,
		});
		// Preferring the summary cut every recovered reply mid-sentence at 500.
		expect(recovered?.text).toBe(body);
		expect(recovered?.text.length).toBeGreaterThan(500);
		expect(recovered?.text.endsWith("끝.")).toBe(true);
	} finally {
		database.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("fetchAssistantSince follows transcript continuation pages and returns the newest turn-scoped assistant", async () => {
	const home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-pages-"));
	const database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const floor = Date.now();
	const cursors: Array<string | undefined> = [];
	const run: CliRunner = async (args) => {
		if (!args.includes("transcript.list")) throw new Error(`unexpected command ${args.join(" ")}`);
		const cursorIndex = args.indexOf("--cursor");
		const cursor = cursorIndex < 0 ? undefined : args[cursorIndex + 1];
		cursors.push(cursor);
		return {
			exitCode: 0,
			stdout: JSON.stringify(
				cursor === undefined
					? {
							page: {
								items: [{ role: "assistant", ts: new Date(floor - 60_000).toISOString(), body: "old answer" }],
								complete: false,
								continuationCursor: "page-2",
							},
						}
					: {
							page: {
								items: [{ role: "assistant", ts: new Date(floor + 1_000).toISOString(), body: "current answer" }],
								complete: true,
							},
						},
			),
			stderr: "",
		};
	};
	const port = new BrokerSessionPort({
		authority,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo: join(home, "workspace"), stallTimeoutMs: 1_000 }),
	});
	try {
		await createOwnedSessionFixture(database, authority, {
			sessionId: "11111111-2222-3333-4444-555555555555",
			repo: join(home, "workspace"),
			originKey: "work/pages",
			epoch: 0,
		});
		const recovered = await port.fetchAssistantSince({
			sessionId: "11111111-2222-3333-4444-555555555555",
			repo: join(home, "workspace"),
			notBeforeMs: floor,
		});
		expect(cursors).toEqual([undefined, "page-2"]);
		expect(recovered).toEqual({ text: "current answer", pages: 2, complete: true });
	} finally {
		database.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("fetchAssistantSince with preferSpoken skips a trailing silent row for the last spoken answer", async () => {
	const home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-spoken-"));
	const database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const floor = Date.now();
	let items: Array<{ role: string; ts: string; body: string }> = [];
	const run: CliRunner = async (args) => {
		if (!args.includes("transcript.list")) throw new Error(`unexpected command ${args.join(" ")}`);
		return { exitCode: 0, stdout: JSON.stringify({ page: { items, complete: true } }), stderr: "" };
	};
	const port = new BrokerSessionPort({
		authority,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo: join(home, "workspace"), stallTimeoutMs: 1_000 }),
	});
	const row = (offsetMs: number, body: string) => ({
		role: "assistant",
		ts: new Date(floor + offsetMs).toISOString(),
		body,
	});
	try {
		await createOwnedSessionFixture(database, authority, {
			sessionId: "11111111-2222-3333-4444-555555555555",
			repo: join(home, "workspace"),
			originKey: "work/spoken",
			epoch: 0,
		});
		const target = {
			sessionId: "11111111-2222-3333-4444-555555555555",
			repo: join(home, "workspace"),
			notBeforeMs: floor,
		};
		items = [
			row(-60_000, "before the turn"),
			row(1_000, "interim"),
			row(2_000, "the real answer"),
			row(3_000, "nothing to add.\n\n[SILENT]"),
			row(4_000, "[SILENT]"),
		];
		expect((await port.fetchAssistantSince({ ...target, preferSpoken: true }))?.text).toBe("the real answer");
		// Without the preference the newest row wins, silent or not (unchanged contract).
		expect((await port.fetchAssistantSince(target))?.text).toBe("[SILENT]");
		// Only silent rows since the floor: the silent row is still reported, never an older turn's answer.
		items = [row(-60_000, "before the turn"), row(1_000, "[SILENT]")];
		expect((await port.fetchAssistantSince({ ...target, preferSpoken: true }))?.text).toBe("[SILENT]");
	} finally {
		database.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("liveness carries the host's activity {state, at} from session inspect, and omits a malformed one", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-activity-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database!, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database!, authority, { sessionId: "owned", originKey: "origin", epoch: 0, repo });
	let session: Record<string, unknown> = {};
	let exitCode = 0;
	let ok: boolean | undefined = true;
	const run: CliRunner = async (args) => {
		if (!args.includes("inspect")) throw new Error(`unexpected command ${args.join(" ")}`);
		return { exitCode, stdout: JSON.stringify({ ok, result: { session } }), stderr: "" };
	};
	const port = new BrokerSessionPort({
		database: database!,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	const target = { sessionId: "owned", repo };
	session = { live: true, activity: { state: "idle", at: 1_790_653_835_000 } };
	expect(await port.liveness(target)).toEqual({
		live: true,
		disowned: false,
		activity: { state: "idle", at: 1_790_653_835_000 },
	});
	session = { live: true, activity: { state: "tool" } };
	expect(await port.liveness(target)).toEqual({ live: true, disowned: false });
	session = { live: true };
	expect(await port.liveness(target)).toEqual({ live: true, disowned: false });
	session = { sessionId: "owned", live: false };
	exitCode = 1;
	expect(await port.liveness(target)).toEqual({ live: undefined, disowned: false });
	exitCode = 0;
	ok = undefined;
	expect(await port.liveness(target)).toEqual({ live: undefined, disowned: false });
	ok = true;
	expect(await port.liveness(target)).toEqual({ live: false, disowned: false });
});

test("close uses the global lifecycle route: the per-session control route prohibits session.close for the daemon CLI", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		if (args.includes("session.close") && args.includes("control"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					ok: false,
					error: {
						code: "adapter_operation_prohibited",
						message: "session.close is unavailable through the SDK session CLI.",
					},
				}),
				stderr: "",
			};
		if (args.includes("session.close"))
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { sessionId: "sdk-1" } }), stderr: "" };
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const port = new BrokerSessionPort({
		authority,
		database,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo: join(home, "workspace"), stallTimeoutMs: 1_000 }),
	});
	await createOwnedSessionFixture(database, authority, {
		sessionId: "sdk-1",
		repo: "/tmp/repo",
		originKey: "work/close",
		epoch: 0,
	});
	await port.close({ sessionId: "sdk-1", repo: "/tmp/repo" });
	expect(calls).toHaveLength(1);
	const args = calls[0]!;
	expect(args.slice(0, 4)).toEqual(["sdk", "session", "raw", "global"]);
	expect(args).toContain("session.close");
	expect(args[args.indexOf("--idempotency-key") + 1]).toMatch(/^gw-close-[0-9a-f-]{36}$/);
	expect(JSON.parse(args[args.indexOf("--json-input") + 1]!)).toEqual({ sessionId: "sdk-1" });
});

test("foreign live and saved sessions and wrong-repo owned UUIDs never reach any SDK surface", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-ownership-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const repo = join(home, "workspace");
	const ownedId = "11111111-2222-3333-4444-555555555555";
	await createOwnedSessionFixture(database, authority, { sessionId: ownedId, originKey: "owned", epoch: 0, repo });
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: "" };
	};
	const port = new BrokerSessionPort({
		database,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	for (const target of [
		{ sessionId: "foreign-live", repo },
		{ sessionId: "foreign-saved", repo },
		{ sessionId: ownedId, repo: join(home, "other-repo") },
	]) {
		const operations: Array<() => Promise<unknown>> = [
			() => port.inspect(target),
			() => port.liveness(target),
			() => port.queueEmpty(target),
			() => port.resume({ ...target, originKey: "foreign", epoch: 0 }),
			() => port.send({ ...target, text: "must not send", opRef: "gw-foreign" }),
			() => port.steer({ ...target, text: "must not steer", clientRef: "gw-steer" }),
			() => port.setModel({ ...target, selection: "model" }),
			() => port.setModel({ ...target, selection: { preset: "profile" } }),
			() => port.setServiceTier({ ...target, tier: "default" }),
			() => port.status({ ...target, opRef: "gw-foreign" }),
			() => port.failedTurnEvidence({ ...target, startedAtMs: 0, terminalAtMs: 1 }),
			() => port.fetchWorkerOutput({ ...target, opRef: "gw-foreign", notBeforeMs: 0 }),
			() => port.fetchLastAssistant(target),
			() => port.fetchAssistantSince({ ...target, notBeforeMs: 0 }),
			() => port.attachTail({ ...target, brokerGeneration: 0 }),
			() => port.runCompaction({ ...target, originKey: "foreign" }),
			() => port.close(target),
			() => port.request({ ...target, text: "must not replay", opRef: "gw-foreign" }),
		];
		for (const operation of operations) await expect(operation()).rejects.toBeInstanceOf(BrokerAuthorityError);
	}
	expect(calls).toEqual([]);
});

test("legacy private bindings cannot initialize a global port or be resumed and rebound", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-legacy-"));
	database = await Store.open(join(home, "gateway.db"));
	database!.transaction((tx) => database!.bindings.bindAtEpoch(tx, "legacy", "private-session", 0));
	const authority = { canonicalAgentDir: join(home, "global"), identity: `gjc:${join(home, "global")}` };
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		throw new Error("private ID must not be interpreted globally");
	};
	expect(
		() =>
			new BrokerSessionPort({
				database: database!,
				authority,
				cli: run,
				tailRunner: new TailRunner({ stream: noRelay, repo: home }),
			}),
	).toThrow(BrokerAuthorityError);
	expect(() =>
		database!.transaction((tx) =>
			database!.bindings.initializeAuthority(tx, authority, database!.inspectBrokerAuthority().populated),
		),
	).toThrow(BrokerAuthorityError);
	expect(database.bindings.getSessionRecord("legacy")).toMatchObject({ sessionId: "private-session", epoch: 0 });
	expect(calls).toEqual([]);
});

test("bind rejects an unowned persisted ID before inspect and without epoch rotation", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-unowned-binding-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database, authority, { sessionId: "owned", originKey: "origin", epoch: 0, repo });
	const record = database.bindings.getSessionRecord("origin")!;
	// Corrupt the read boundary deliberately: no production adoption API is used.
	const getSessionRecord = database!.bindings.getSessionRecord.bind(database!.bindings);
	database!.bindings.getSessionRecord = () => ({ ...record, sessionId: "private-session" });
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		throw new Error("unowned binding reached SDK");
	};
	const port = new BrokerSessionPort({
		database,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	try {
		await expect(port.bind({ originKey: "origin", epoch: 0, repo })).rejects.toBeInstanceOf(BrokerAuthorityError);
		expect(calls).toEqual([]);
	} finally {
		database!.bindings.getSessionRecord = getSessionRecord;
	}
	expect(database.bindings.getSessionRecord("origin")).toEqual(record);
});

test("historical owned bindings remain readable after epoch retirement but fail after authority cutover", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-history-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database, authority, {
		sessionId: "retired-owned",
		originKey: "origin",
		epoch: 0,
		repo,
	});
	database.close();
	database = await Store.open(join(home, "gateway.db"));
	database.bindings.assertAuthority(authority);
	database!.transaction((tx) => database!.bindings.rotateEpoch(tx, "origin"));
	await createOwnedSessionFixture(database, authority, {
		sessionId: "current-owned",
		originKey: "origin",
		epoch: 1,
		repo,
	});
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		return {
			exitCode: 0,
			stdout: JSON.stringify({ ok: true, page: { items: ["historical answer"], complete: true } }),
			stderr: "",
		};
	};
	const port = new BrokerSessionPort({
		database,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	expect((await port.fetchLastAssistant({ sessionId: "retired-owned", repo })).text).toBe("historical answer");
	expect(database.bindings.assertOwnedSession("retired-owned", repo, authority)).toMatchObject({
		originKey: "origin",
		epoch: 0,
	});
	const targetAuthority = {
		canonicalAgentDir: join(home, "other-agent"),
		identity: `gjc:${join(home, "other-agent")}`,
	};
	database!.transaction((tx) =>
		database!.bindings.cutoverBrokerAuthority(tx, {
			expectedAuthority: authority,
			targetAuthority,
			evidence: "test fixture cutover",
		}),
	);
	await expect(port.bind({ originKey: "origin", epoch: 2, repo })).rejects.toBeInstanceOf(BrokerAuthorityError);
	await expect(port.fetchLastAssistant({ sessionId: "retired-owned", repo })).rejects.toBeInstanceOf(
		BrokerAuthorityError,
	);
	expect(calls).toHaveLength(1);
});

test("authority failures propagate through recovery catches without rebind or replay", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-authority-error-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database, authority, { sessionId: "owned", originKey: "origin", epoch: 0, repo });
	const refusal = new BrokerAuthorityError("authority_mismatch");
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		throw refusal;
	};
	const port = new BrokerSessionPort({
		database,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	const target = { sessionId: "owned", repo };
	for (const operation of [
		() => port.bind({ originKey: "origin", epoch: 0, repo }),
		() => port.bind({ originKey: "new-origin", epoch: 0, repo }),
		() => port.inspect(target),
		() => port.liveness(target),
		() => port.runCompaction({ ...target, originKey: "origin" }),
		() => port.fetchWorkerOutput({ ...target, opRef: "gw-owned", notBeforeMs: 0 }),
	])
		await expect(operation()).rejects.toBe(refusal);
	expect(database.bindings.getSessionRecord("origin")).toMatchObject({ sessionId: "owned", epoch: 0 });
	expect(database.bindings.getSessionRecord("new-origin")).toBeUndefined();
	expect(calls.filter((args) => args.includes("session.create"))).toHaveLength(1);
	expect(calls.some((args) => args.includes("session.resume") || args.includes("send"))).toBe(false);
});

test("owned SDK reads and controls ignore unrelated corrupt lane history without hiding census failures", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-isolated-history-"));
	const path = join(home, "gateway.db");
	database = await Store.open(path);
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database, authority, { sessionId: "owned", originKey: "origin", epoch: 0, repo });
	const raw = new Database(path);
	try {
		raw
			.query(
				"INSERT INTO lane_jobs(job_id, lane_key, branch, worktree_path, state, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				"lanejob-unrelated",
				"work-unrelated",
				"main",
				"/unrelated",
				"awaiting_operator",
				"{",
				"2026-09-08T00:00:00.000Z",
				"2026-09-08T00:00:00.000Z",
			);
	} finally {
		raw.close();
	}
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push([...args]);
		return {
			exitCode: 0,
			stdout: JSON.stringify({
				ok: true,
				page: { items: ["owned answer"], complete: true },
				result: { changed: true },
			}),
			stderr: "",
		};
	};
	const options = {
		database,
		authority,
		cli: run,
		instanceId: "isolated-history",
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	};
	const port = new BrokerSessionPort(options);
	expect((await port.fetchLastAssistant({ sessionId: "owned", repo })).text).toBe("owned answer");
	expect(await port.setModel({ sessionId: "owned", repo, selection: "model" })).toEqual({ changed: true });
	expect(calls).toHaveLength(2);
	expect(() => database!.inspectBrokerAuthority()).toThrow();
	expect(database.work.laneJobJson("lanejob-unrelated")).toBe("{");
	expect(() =>
		database!.transaction((tx) =>
			database!.bindings.cutoverBrokerAuthority(tx, {
				expectedAuthority: authority,
				targetAuthority: { ...authority, identity: "different" },
				evidence: "must validate history",
				disposition: "quarantine",
			}),
		),
	).toThrow();
	await expect(port.fetchLastAssistant({ sessionId: "foreign", repo })).rejects.toBeInstanceOf(BrokerAuthorityError);
	await expect(port.setModel({ sessionId: "foreign", repo, selection: "model" })).rejects.toBeInstanceOf(
		BrokerAuthorityError,
	);
	expect(() => new BrokerSessionPort({ ...options, authority: { ...authority, identity: "wrong" } })).toThrow(
		"authority_mismatch",
	);
	expect(calls).toHaveLength(2);
});
for (const fixture of [
	{ reply: { ok: false, error: { code: "busy" } }, refused: true },
	{ reply: { ok: false, error: { code: "session_unavailable" } }, refused: false },
	{ reply: { ok: true, result: { accepted: false, status: "rejected", error: { code: "busy" } } }, refused: false },
	{
		reply: {
			ok: true,
			result: { accepted: false, status: "rejected", clientRef: "expected-ref", error: { code: "busy" } },
		},
		refused: true,
	},
	{
		reply: {
			ok: true,
			result: { accepted: false, status: "rejected", clientRef: "wrong-ref", error: { code: "busy" } },
		},
		refused: false,
	},
	{ reply: { ok: true, result: { accepted: true, clientRef: "wrong-ref" } }, refused: false },
	{ reply: { ok: true, result: { accepted: true } }, refused: false },
	{ reply: { ok: true, result: { accepted: true, status: "rejected", clientRef: "expected-ref" } }, refused: false },
	{
		reply: { ok: true, result: { accepted: true, status: "accepted", clientRef: "expected-ref", ok: false } },
		refused: false,
	},
	{ reply: { ok: true, result: {} }, refused: false },
] as const)
	test(`steer preserves authoritative rejection versus ambiguity: ${JSON.stringify(fixture)}`, async () => {
		home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
		database = await Store.open(join(home, "gateway.db"));
		const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
		await createOwnedSessionFixture(database, authority, {
			sessionId: "sdk-1",
			repo: "/tmp/repo",
			originKey: "steer-receipt",
			epoch: 0,
		});
		const run: CliRunner = async () => {
			throw new Error("steer must not spawn a CLI");
		};
		const relay = scriptedRelay((request) => {
			expect(request).toEqual({
				type: "control_request",
				operation: "turn.steer",
				input: { text: "input", clientRef: "expected-ref" },
			});
			return fixture.reply as ReturnType<Parameters<typeof scriptedRelay>[0]>;
		});
		const port = new BrokerSessionPort({
			database,
			authority,
			cli: run,
			tailRunner: new TailRunner({ stream: relay.spawn, repo: join(home, "workspace"), stallTimeoutMs: 1_000 }),
		});
		let failure: unknown;
		try {
			await port.steer({ sessionId: "sdk-1", repo: "/tmp/repo", text: "input", clientRef: "expected-ref" });
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(GjcCliError);
		expect(((failure as GjcCliError).details as { refused?: boolean } | undefined)?.refused === true).toBe(
			fixture.refused,
		);
	});

test("a relay that dies before the steer reply is ambiguity, never a definitive rejection", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	await createOwnedSessionFixture(database, authority, {
		sessionId: "sdk-1",
		repo: "/tmp/repo",
		originKey: "steer-torn",
		epoch: 0,
	});
	const relay = scriptedRelay(() => new Promise(() => {}));
	const port = new BrokerSessionPort({
		database,
		authority,
		cli: async () => {
			throw new Error("steer must not spawn a CLI");
		},
		tailRunner: new TailRunner({ stream: relay.spawn, repo: join(home, "workspace"), requestTimeoutMs: 50 }),
	});
	const attempt = port.steer({ sessionId: "sdk-1", repo: "/tmp/repo", text: "input", clientRef: "expected-ref" });
	await Bun.sleep(5);
	relay.streams[0]!.close();
	const failure = await attempt.catch((error: unknown) => error);
	expect(failure).toBeInstanceOf(Error);
	expect((failure as { details?: { refused?: boolean } }).details?.refused).toBeUndefined();
	expect(isDefinitiveSteerRejection(failure)).toBe(false);
});

test("send distinguishes an explicit model refusal from a transport error with the same code", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database, authority, {
		sessionId: "sdk-1",
		repo,
		originKey: "model-refusal",
		epoch: 0,
	});
	const refusalRelay = scriptedRelay((request) => {
		if (request.operation !== "turn.prompt") throw new Error(`unexpected request ${request.operation}`);
		return { ok: false, error: { code: "model_not_selected", message: "The requested model is unavailable." } };
	});
	const port = new BrokerSessionPort({
		database,
		authority,
		cli: async () => {
			throw new Error("unexpected CLI command");
		},
		tailRunner: new TailRunner({ stream: refusalRelay.spawn, repo }),
	});
	const refusal = await port
		.send({ sessionId: "sdk-1", repo, text: "prompt", opRef: "gw-p-model-refusal" })
		.catch((error: unknown) => error);
	expect(refusal).toBeInstanceOf(ModelNotSelectedError);
	expect(refusal).toMatchObject({ opRef: "gw-p-model-refusal", code: "model_not_selected" });
	expect(refusalRelay.requests.filter((request) => request.operation === "turn.prompt")).toHaveLength(1);

	const transportError = new GjcCliError("relay failed", 0, "", { code: "model_not_selected" });
	const transportRelay = {
		control: async () => {
			throw transportError;
		},
	} as unknown as TailHandle;
	await expect(
		port.send({ sessionId: "sdk-1", repo, text: "prompt", opRef: "gw-p-model-transport", relay: transportRelay }),
	).rejects.toBe(transportError);
});

for (const fixture of [
	{ label: "diagnostic text", reply: { ok: false, error: { message: "model_not_selected" } } },
	{ label: "nested code", reply: { ok: false, error: { detail: { code: "model_not_selected" } } } },
	{ label: "wrong case", reply: { ok: false, error: { code: "MODEL_NOT_SELECTED" } } },
	{ label: "non-string code", reply: { ok: false, error: { code: 42 } } },
	{ label: "malformed error", reply: { ok: false, error: "model_not_selected" } },
	{ label: "success data", reply: { ok: true, result: { code: "model_not_selected" } } },
] as const) {
	test(`send does not authenticate a model refusal from ${fixture.label}`, async () => {
		home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
		database = await Store.open(join(home, "gateway.db"));
		const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
		const repo = join(home, "workspace");
		await createOwnedSessionFixture(database, authority, {
			sessionId: "sdk-1",
			repo,
			originKey: "model-refusal",
			epoch: 0,
		});
		const relay = scriptedRelay(() => fixture.reply as ReturnType<Parameters<typeof scriptedRelay>[0]>);
		const port = new BrokerSessionPort({
			database,
			authority,
			cli: async () => {
				throw new Error("unexpected CLI call");
			},
			tailRunner: new TailRunner({ stream: relay.spawn, repo }),
		});
		const outcome = await port
			.send({ sessionId: "sdk-1", repo, text: "input", opRef: "gw-p-nonrefusal" })
			.catch((error: unknown) => error);
		expect(outcome).not.toBeInstanceOf(ModelNotSelectedError);
		expect(relay.requests.filter((request) => request.operation === "turn.prompt")).toHaveLength(1);
	});
}

test("send waits out a `busy` refusal and resends under the same op-ref once the turn is free", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));

	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	await createOwnedSessionFixture(database, authority, {
		sessionId: "sdk-1",
		repo: join(home, "workspace"),
		originKey: "busy-wait",
		epoch: 0,
	});
	const repo = join(home, "workspace");
	const sends: string[] = [];
	const sleeps: number[] = [];
	let clock = 0;
	const run: CliRunner = async (args) => {
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const relay = scriptedRelay((request) => {
		if (request.operation !== "turn.prompt") throw new Error(`unexpected request ${request.operation}`);
		sends.push(String(request.input.clientRef));
		if (sends.length < 3)
			return { ok: false, error: { code: "busy", message: "turn.prompt is unavailable while the agent is busy" } };
		return { ok: true, result: { commandId: "c", turnId: "t", accepted: true } };
	});
	const port = new BrokerSessionPort({
		database,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: relay.spawn, repo }),
		now: () => clock,
		sleep: async (ms) => {
			sleeps.push(ms);
			clock += ms;
		},
	});
	const receipt = await port.send({ sessionId: "sdk-1", repo, text: "hi", opRef: "gw-p-busy1" });
	expect(receipt.operationRef).toBe("gw-p-busy1");
	expect(sends).toEqual(["gw-p-busy1", "gw-p-busy1", "gw-p-busy1"]);
	expect(sleeps).toEqual([2_000, 2_000]);
});

test("send surfaces `busy` once the bounded wait is exhausted, never having sent", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));

	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	await createOwnedSessionFixture(database, authority, {
		sessionId: "sdk-1",
		repo: join(home, "workspace"),
		originKey: "busy-exhaust",
		epoch: 0,
	});
	const repo = join(home, "workspace");
	let clock = 0;
	let sends = 0;
	const run: CliRunner = async () => {
		throw new Error("unexpected command");
	};
	const relay = scriptedRelay(() => {
		sends++;
		return { ok: false, error: { code: "busy", message: "busy" } };
	});
	const port = new BrokerSessionPort({
		database,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: relay.spawn, repo }),
		now: () => clock,
		sleep: async (ms) => {
			clock += ms;
		},
	});
	await expect(
		port.send({ sessionId: "sdk-1", repo, text: "hi", opRef: "gw-p-busy2", busyWaitMs: 5_000 }),
	).rejects.toThrow(/busy/);
	// Attempts at 0s, 2s, 4s, 6s; the 6s refusal lands past the 5s deadline and surfaces.
	expect(sends).toBe(4);
});

async function busyHostFixture(originKey: string) {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const agentDir = join(home, "agent");
	const authority = initializeTestBrokerAuthority(database, agentDir);
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database, authority, { sessionId: "sdk-1", repo, originKey, epoch: 0 });
	const bucket = join(agentDir, "sessions", "bucket");
	await mkdir(bucket, { recursive: true });
	const transcript = join(bucket, "2026-10-26T00-00-00_sdk-1.jsonl");
	await writeFile(transcript, '{"type":"session"}\n');
	return { repo, transcript, authority };
}

/** `session inspect` for a host that reports `active` with an activity stamp that never moves. */
const wedgedInspect: CliRunner = async (args) => {
	if (args.join(" ") !== "sdk session inspect sdk-1") throw new Error(`unexpected command ${args.join(" ")}`);
	return {
		exitCode: 0,
		stdout: JSON.stringify({ ok: true, result: { session: { live: true, activity: { state: "active", at: 1_000 } } } }),
		stderr: "",
	};
};

test("a busy host whose activity stamp and transcript never move is reported stalled, never having sent (#687)", async () => {
	const { repo, authority } = await busyHostFixture("busy-stalled");
	let clock = 0;
	let sends = 0;
	const relay = scriptedRelay(() => {
		sends++;
		return { ok: false, error: { code: "busy", message: "busy" } };
	});
	const port = new BrokerSessionPort({
		database: database!,
		authority,
		cli: wedgedInspect,
		tailRunner: new TailRunner({ stream: relay.spawn, repo }),
		now: () => clock,
		sleep: async (ms) => {
			clock += ms;
		},
	});
	const error = await port
		.send({ sessionId: "sdk-1", repo, text: "hi", opRef: "gw-p-stall1", busyStallMs: 60_000 })
		.catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(SessionBusyStalledError);
	expect((error as SessionBusyStalledError).silentMs).toBe(60_000);
	expect((error as SessionBusyStalledError).evidence).toContain("activity=active@1000");
	// The busy refusal is durable: the prompt was provably never accepted.
	expect(port.promptRefusal({ sessionId: "sdk-1", repo, opRef: "gw-p-stall1" })).toBe("busy");
	// Sampled at 0s, 30s and 60s; it gave up at 60s, long before the 10-minute busy deadline.
	expect(clock).toBe(60_000);
	expect(sends).toBe(31);
});

test("a busy host whose transcript keeps growing is waited out, not reported stalled (#687)", async () => {
	const { repo, transcript, authority } = await busyHostFixture("busy-progress");
	let clock = 0;
	let sends = 0;
	const relay = scriptedRelay(() => {
		sends++;
		if (sends < 100) return { ok: false, error: { code: "busy", message: "busy" } };
		return { ok: true, result: { commandId: "c", turnId: "t", accepted: true } };
	});
	const port = new BrokerSessionPort({
		database: database!,
		authority,
		cli: wedgedInspect,
		tailRunner: new TailRunner({ stream: relay.spawn, repo }),
		now: () => clock,
		sleep: async (ms) => {
			clock += ms;
			// The running turn keeps writing its transcript.
			await appendFile(transcript, `{"type":"message","n":${clock}}\n`);
		},
	});
	const receipt = await port.send({
		sessionId: "sdk-1",
		repo,
		text: "hi",
		opRef: "gw-p-progress1",
		busyStallMs: 60_000,
	});
	expect(receipt.operationRef).toBe("gw-p-progress1");
	// 99 busy refusals spanned 198s, more than three stall windows, without a stall.
	expect(clock).toBe(198_000);
});

async function busyRefusalOutcome(
	options: { readonly cli: CliRunner; readonly writeTranscript: boolean; readonly busyStallMs: number },
	opRef: string,
): Promise<{ readonly error: unknown; readonly clock: number }> {
	const { repo, transcript, authority } = await busyHostFixture(opRef);
	if (!options.writeTranscript) await rm(transcript);
	let clock = 0;
	const relay = scriptedRelay(() => ({ ok: false, error: { code: "busy", message: "busy" } }));
	const port = new BrokerSessionPort({
		database: database!,
		authority,
		cli: options.cli,
		tailRunner: new TailRunner({ stream: relay.spawn, repo }),
		now: () => clock,
		sleep: async (ms) => {
			clock += ms;
		},
	});
	const error = await port
		.send({ sessionId: "sdk-1", repo, text: "hi", opRef, busyStallMs: options.busyStallMs })
		.catch((caught: unknown) => caught);
	return { error, clock };
}

test("an unreadable inspect beside a static transcript is not stall evidence (#687)", async () => {
	const failingInspect: CliRunner = async () => {
		throw new Error("inspect timed out");
	};
	const { error, clock } = await busyRefusalOutcome(
		{ cli: failingInspect, writeTranscript: true, busyStallMs: 60_000 },
		"gw-p-partial1",
	);
	expect(error).not.toBeInstanceOf(SessionBusyStalledError);
	expect(String(error)).toMatch(/busy/);
	// The wait ran to its deadline (stall bound + one sample), never concluding a stall.
	expect(clock).toBeGreaterThanOrEqual(90_000);
});

test("a static activity stamp without a readable transcript is not stall evidence (#687)", async () => {
	const { error } = await busyRefusalOutcome(
		{ cli: wedgedInspect, writeTranscript: false, busyStallMs: 60_000 },
		"gw-p-partial2",
	);
	expect(error).not.toBeInstanceOf(SessionBusyStalledError);
	expect(String(error)).toMatch(/busy/);
});

test("a stall bound longer than the default busy wait is still reached, not requeued at ten minutes (#687)", async () => {
	const { error, clock } = await busyRefusalOutcome(
		{ cli: wedgedInspect, writeTranscript: true, busyStallMs: 15 * 60_000 },
		"gw-p-long-stall",
	);
	expect(error).toBeInstanceOf(SessionBusyStalledError);
	expect((error as SessionBusyStalledError).silentMs).toBe(15 * 60_000);
	expect(clock).toBe(15 * 60_000);
});

for (const when of ["before", "flush", "after"] as const) {
	test(`a busy retry whose relay dies ${when === "flush" ? "flushing" : `${when} writing`} the prompt ${when === "before" ? "keeps the busy refusal" : "stays ambiguous"} (#689)`, async () => {
		home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
		database = await Store.open(join(home, "gateway.db"));
		const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
		const repo = join(home, "workspace");
		await createOwnedSessionFixture(database, authority, {
			sessionId: "sdk-1",
			repo,
			originKey: `busy-${when}`,
			epoch: 0,
		});
		let prompts = 0;
		let relay!: ReturnType<typeof scriptedRelay>;
		relay = scriptedRelay((request) => {
			if (request.operation !== "turn.prompt") throw new Error(`unexpected request ${request.operation}`);
			prompts++;
			if (prompts === 1) return { ok: false, error: { code: "busy", message: "busy" } };
			// The frame reached the host, which then died before answering.
			relay.streams.at(-1)?.close();
			return new Promise<never>(() => {});
		});
		const port = new BrokerSessionPort({
			database,
			authority,
			cli: async () => {
				throw new Error("unexpected command");
			},
			tailRunner: new TailRunner({ stream: relay.spawn, repo }),
			sleep: async () => {
				const stream = relay.streams.at(-1);
				if (when === "before") stream?.close();
				if (when === "flush" && stream) {
					// Production writes to the pipe and then flushes; a flush failure
					// follows a frame that may already be on its way to the host.
					const write = stream.write.bind(stream);
					stream.write = (line: string) => {
						write(line);
						if (line.includes('"turn.prompt"')) throw new Error("EPIPE: broken pipe on flush");
					};
				}
			},
		});
		const opRef = `gw-p-busy-${when}`;
		await expect(port.send({ sessionId: "sdk-1", repo, text: "hi", opRef })).rejects.toThrow(/closed/);
		const intent = database.bindings.brokerOperation(authority, "turn.prompt", JSON.stringify(["sdk-1", opRef]));
		if (when === "before") {
			expect(prompts).toBe(1);
			expect(port.promptRefusal({ sessionId: "sdk-1", repo, opRef })).toBe("busy");
		} else if (when === "flush") {
			expect(
				relay.streams.flatMap((stream) => stream.written).filter((frame) => frame.operation === "turn.prompt"),
			).toHaveLength(2);
			expect(intent?.state).toBe("pending");
			expect(port.promptRefusal({ sessionId: "sdk-1", repo, opRef })).toBeUndefined();
		} else {
			expect(prompts).toBe(2);
			expect(intent?.state).toBe("pending");
			expect(port.promptRefusal({ sessionId: "sdk-1", repo, opRef })).toBeUndefined();
		}
	});
}

test("request keeps observing an accepted op on the CLI when its relay tears mid-turn, never abandoning it", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database, authority, { sessionId: "sdk-1", repo, originKey: "torn", epoch: 0 });
	const cliStatus: string[] = [];
	let cliReports = 0;
	const run: CliRunner = async (args) => {
		if (args.includes("status")) {
			cliStatus.push(args[args.indexOf("status") + 2] ?? "");
			cliReports += 1;
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					ok: true,
					result: {
						operationRef: "gw-torn-1",
						status: {
							status: cliReports < 2 ? "in_flight" : "terminal_ok",
							clientRef: "gw-torn-1",
							...(cliReports >= 2 ? { outcome: { kind: "stopped", reason: "end_turn", provenance: "agent_end" } } : {}),
						},
						summary: { completed: cliReports >= 2 },
					},
				}),
				stderr: "",
			};
		}
		if (args.includes("session.last_assistant"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({ type: "query_response", ok: true, page: { items: ["survived"], complete: true } }),
				stderr: "",
			};
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	let relayQueries = 0;
	const relay = scriptedRelay((request) => {
		if (request.operation === "turn.prompt")
			return { ok: true, result: { commandId: "c", turnId: "t", accepted: true, clientRef: request.input.clientRef } };
		relayQueries += 1;
		// The relay tears on the first status read: the answer never comes.
		relay.streams[0]!.close();
		return new Promise(() => {});
	});
	const port = new BrokerSessionPort({
		database,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: relay.spawn, repo, requestTimeoutMs: 200 }),
	});
	const result = await port.request({ sessionId: "sdk-1", repo, text: "go", opRef: "gw-torn-1", pollMs: 0 });
	expect(result.status.status.status).toBe("terminal_ok");
	expect(result.assistant.text).toBe("survived");
	expect(relayQueries).toBe(1);
	// The SAME clientRef was observed on the CLI after the tear; nothing was re-sent.
	expect(cliStatus.every((ref) => ref === "gw-torn-1")).toBe(true);
	expect(cliReports).toBe(2);
	expect(relay.requests.filter((request) => request.operation === "turn.prompt")).toHaveLength(1);
});

// Issue #9: the bounded request wait was a fixed wall-clock cap. Long monitor
// turns (canonicalize, townhall) legitimately run 25-40 minutes while emitting
// tool activity the whole way, and were killed as SessionRequestTimeoutError
// at the 1800 s mark with the work still landing. The wait is an inactivity
// lease: frames attributed to the turn refresh it; silence still ends it.
// Uncorrelated session broadcasts (lifecycle/idle hints that reach every relay)
// are not the turn's activity and must not extend it.
for (const traffic of ["correlated", "silent", "uncorrelated"] as const) {
	const progressing = traffic === "correlated";
	test(`request wait is an activity lease: a turn with ${traffic} traffic ${progressing ? "survives past" : "is not spared past"} waitTimeoutMs`, async () => {
		home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
		database = await Store.open(join(home, "gateway.db"));
		const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
		const repo = join(home, "workspace");
		await createOwnedSessionFixture(database, authority, { sessionId: "sdk-1", repo, originKey: "lease", epoch: 0 });
		const run: CliRunner = async (args) => {
			throw new Error(`unexpected command ${args.join(" ")}`);
		};
		let clock = 0;
		let polls = 0;
		const ids = { commandId: "cmd-lease", turnId: "turn-lease" };
		const relay = scriptedRelay((request) => {
			if (request.operation === "turn.prompt")
				return { ok: true, result: { ...ids, accepted: true, clientRef: request.input.clientRef } };
			if (request.operation === "session.last_assistant")
				return { ok: true, page: { items: ["landed"], complete: true } };
			polls += 1;
			// Terminal only on the 6th poll (clock 5000 ms); the lease is 2500 ms.
			return {
				ok: true,
				result: {
					kind: "prompt",
					status: polls >= 6 ? "terminal_ok" : "in_flight",
					clientRef: request.input.clientRef,
					...(polls >= 6 ? { outcome: { kind: "stopped", reason: "end_turn", provenance: "agent_end" } } : {}),
				},
			};
		});
		const port = new BrokerSessionPort({
			database,
			authority,
			cli: run,
			tailRunner: new TailRunner({ stream: relay.spawn, repo, now: () => clock }),
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
				if (traffic === "correlated")
					relay.streams[0]!.host({ type: "event", kind: "tool_execution_update", ...ids, payload: { event: {} } });
				else if (traffic === "uncorrelated") {
					relay.streams[0]!.host({ type: "agent_end" });
					relay.streams[0]!.host({ type: "activity", state: "idle" });
				}
				// Let the pushed frame reach the handle before the next deadline check.
				await Bun.sleep(1);
			},
		});
		const attempt = port.request({
			sessionId: "sdk-1",
			repo,
			text: "long work",
			opRef: "gw-lease-1",
			pollMs: 1000,
			waitTimeoutMs: 2500,
		});
		if (progressing) {
			const result = await attempt;
			expect(result.status.status.status).toBe("terminal_ok");
			expect(result.assistant.text).toBe("landed");
			expect(clock).toBe(5000);
		} else {
			const failure = await attempt.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(SessionRequestTimeoutError);
			expect((failure as SessionRequestTimeoutError).lastStatus.status.status).toBe("in_flight");
			expect(clock).toBe(3000);
		}
	});
}

test("splitThinkingSuffix separates a trailing thinking level and leaves other colons alone", async () => {
	const { splitThinkingSuffix } = await import("../src/orchestrator/session-port");
	expect(splitThinkingSuffix("anthropic/claude-opus-5-5:xhigh")).toEqual({
		model: "anthropic/claude-opus-5-5",
		thinking: "xhigh",
	});
	expect(splitThinkingSuffix("anthropic/claude-opus-5-5")).toEqual({ model: "anthropic/claude-opus-5-5" });
	expect(splitThinkingSuffix("openai-codex/gpt-5.5:high")).toEqual({ model: "openai-codex/gpt-5.5", thinking: "high" });
	// An unknown suffix is not a level: keep the whole selector so the SDK reports it.
	expect(splitThinkingSuffix("anthropic/claude-opus-5-5:turbo")).toEqual({ model: "anthropic/claude-opus-5-5:turbo" });
	expect(splitThinkingSuffix(":xhigh")).toEqual({ model: ":xhigh" });
});

test("contextUsage reads context.get usage from the relay's query page", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database!, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database!, authority, {
		sessionId: "sdk-1",
		repo,
		originKey: "context-usage",
		epoch: 0,
	});
	const run: CliRunner = async (args) => {
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	// The live host answers resource queries with a top-level page, not a result
	// (measured: gjc 0.17 context.get on a live gateway session, 2026-09-30).
	let reply: Record<string, unknown> = {
		ok: true,
		page: {
			items: [{ usage: { contextWindow: 1_000_000, percent: 17.7493, source: "provider_anchor" }, isStreaming: false }],
			complete: true,
		},
	};
	const relay = scriptedRelay((request) => {
		expect(request).toEqual({ type: "query_request", operation: "context.get", input: {} });
		return reply as ReturnType<Parameters<typeof scriptedRelay>[0]>;
	});
	const port = new BrokerSessionPort({
		database: database!,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: relay.spawn, repo }),
	});
	const tail = await port.attachTail({ sessionId: "sdk-1", brokerGeneration: 0, repo });
	try {
		// The wire usage has no token count: tokens are the percent of the window.
		expect(await port.contextUsage({ sessionId: "sdk-1", repo, relay: tail })).toEqual({
			percent: 17.7493,
			tokens: 177_493,
		});
		reply = { ok: true, page: { items: [{ usage: { contextWindow: 1_000_000, percent: null, source: "unknown" } }] } };
		expect(await port.contextUsage({ sessionId: "sdk-1", repo, relay: tail })).toBeUndefined();
		reply = { ok: true, page: { items: [{ usage: { percent: 12, source: "heuristic" } }] } };
		expect(await port.contextUsage({ sessionId: "sdk-1", repo, relay: tail })).toBeUndefined();
		reply = { ok: false, error: { code: "unsupported_query", message: "context.get is unavailable" } };
		expect(await port.contextUsage({ sessionId: "sdk-1", repo, relay: tail })).toBeUndefined();
	} finally {
		await tail.close();
	}
});

test("turnRunning requires a complete live idle snapshot with empty queues, over CLI and relay", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database!, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database!, authority, {
		sessionId: "sdk-1",
		repo,
		originKey: "turn-running",
		epoch: 0,
	});
	let reply: Record<string, unknown> = {};
	let cliReads = 0;
	let exitCode = 0;
	const run: CliRunner = async (args, options) => {
		cliReads++;
		expect(args).toContain("context.get");
		expect(options?.timeoutMs).toBe(10_000);
		return { exitCode, stdout: JSON.stringify(reply), stderr: "" };
	};
	const relay = scriptedRelay((request) => {
		expect(request).toEqual({ type: "query_request", operation: "context.get", input: {} });
		return reply as ReturnType<Parameters<typeof scriptedRelay>[0]>;
	});
	const port = new BrokerSessionPort({
		database: database!,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: relay.spawn, repo }),
	});
	const tail = await port.attachTail({ sessionId: "sdk-1", brokerGeneration: 0, repo });
	const idle = { isStreaming: false, steeringQueueDepth: 0, followupQueueDepth: 0 };
	const cases: Array<[Record<string, unknown>, boolean | undefined]> = [
		[{ ok: true, page: { items: [idle], complete: true } }, false],
		[{ ok: true, page: { items: [{ isStreaming: true }], complete: true } }, true],
		[{ ok: true, page: { items: [{ ...idle, steeringQueueDepth: 1 }], complete: true } }, true],
		[{ ok: true, page: { items: [{ ...idle, followupQueueDepth: 1 }], complete: true } }, true],
		...[
			{ isStreaming: false },
			{ ...idle, isStreaming: "false" },
			{ ...idle, steeringQueueDepth: -1 },
			{ ...idle, followupQueueDepth: "0" },
		].map((snapshot): [Record<string, unknown>, undefined] => [
			{ ok: true, page: { items: [snapshot], complete: true } },
			undefined,
		]),
		[{ ok: true, page: { items: [idle], complete: false } }, undefined],
		[{ ok: true, page: { items: [], complete: true } }, undefined],
		[{ ok: true, page: { items: [idle, idle], complete: true } }, undefined],
		[{ ok: false, error: { code: "unsupported_query" } }, undefined],
		[{ ok: true, result: idle }, undefined],
	];
	try {
		for (const [response, expected] of cases) {
			reply = response;
			const before = cliReads;
			expect(await port.turnRunning({ sessionId: "sdk-1", repo, relay: tail })).toBe(expected);
			expect(cliReads).toBe(before);
			expect(await port.turnRunning({ sessionId: "sdk-1", repo })).toBe(expected);
		}
		await tail.close();
		reply = { ok: true, page: { items: [idle], complete: true } };
		const before = cliReads;
		expect(await port.turnRunning({ sessionId: "sdk-1", repo, relay: tail })).toBe(false);
		expect(cliReads).toBe(before + 1);
		exitCode = 1;
		expect(await port.turnRunning({ sessionId: "sdk-1", repo })).toBeUndefined();
	} finally {
		await tail.close();
	}
});

test("runCompaction waits minutes for gjc to finish compacting and maps its receipt", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database!, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database!, authority, { sessionId: "sdk-1", repo, originKey: "compact", epoch: 0 });
	const calls: { args: string[]; timeoutMs: number | undefined }[] = [];
	let reply: Record<string, unknown> = { ok: true, result: { started: true } };
	const run: CliRunner = async (args, options) => {
		calls.push({ args: [...args], timeoutMs: options?.timeoutMs });
		return { exitCode: 0, stdout: JSON.stringify(reply), stderr: "" };
	};
	const port = new BrokerSessionPort({
		database: database!,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	const target = { sessionId: "sdk-1", repo, originKey: "compact" };
	// gjc answers compaction.run only once compaction finished: tens of seconds
	// at a few hundred thousand tokens, past the 30s default command bound.
	expect(await port.runCompaction(target)).toEqual({ status: "succeeded" });
	expect(calls).toHaveLength(1);
	expect(calls[0]!.args).toContain("compaction.run");
	expect(calls[0]!.timeoutMs).toBeGreaterThanOrEqual(120_000);
	reply = { ok: true, result: { skipped: true } };
	expect(await port.runCompaction(target)).toEqual({ status: "skipped" });
	reply = { ok: true, result: {} };
	expect(await port.runCompaction(target)).toEqual({ status: "failed" });
});

test("runCompaction gives gjc's own request the compaction budget and reports a run that may still be compacting", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database!, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database!, authority, { sessionId: "sdk-1", repo, originKey: "compact", epoch: 0 });
	const calls: { args: string[]; timeoutMs: number | undefined }[] = [];
	// gjc's public command-error envelope; `timeout` is what its session router
	// returns when the host has not replied within the request budget.
	const commandError = (code: string, outcomeCertainty: string) =>
		JSON.stringify({
			schema: "gjc.command-error",
			version: 1,
			ok: false,
			command: ["sdk", "session", "raw", "control"],
			error: { code, category: code, message: "failure", retryability: "unknown", outcomeCertainty, references: [] },
			complete: true,
		});
	let respond: () => Promise<{ exitCode: number; stdout: string; stderr: string }> = async () => ({
		exitCode: 0,
		stdout: JSON.stringify({ ok: true, result: { started: true } }),
		stderr: "",
	});
	const run: CliRunner = async (args, options) => {
		calls.push({ args: [...args], timeoutMs: options?.timeoutMs });
		return await respond();
	};
	const port = new BrokerSessionPort({
		database: database!,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	const target = { sessionId: "sdk-1", repo, originKey: "compact" };

	expect(await port.runCompaction(target)).toEqual({ status: "succeeded" });
	// Without --timeout-ms gjc's session request gives up after 40 s while the host keeps compacting.
	const args = calls[0]!.args;
	const flag = args.indexOf("--timeout-ms");
	expect(flag).toBeGreaterThan(args.indexOf("compaction.run"));
	const requestBudgetMs = Number(args[flag + 1]);
	// One five-minute deadline end to end: the process bound (CLI slot wait included)
	// is the whole budget, and gjc's request ends a little earlier so its reply is read.
	expect(calls[0]!.timeoutMs).toBe(300_000);
	expect(requestBudgetMs).toBe(285_000);

	// gjc's request timeout settles only the client; the host may still be compacting.
	respond = async () => ({ exitCode: 1, stdout: commandError("timeout", "unknown"), stderr: "" });
	expect(await port.runCompaction(target)).toEqual({ status: "failed", code: "timeout", outcomeUnknown: true });
	respond = async () => ({ exitCode: 1, stdout: commandError("uncertain_after_send", "unknown"), stderr: "" });
	expect(await port.runCompaction(target)).toEqual({
		status: "failed",
		code: "uncertain_after_send",
		outcomeUnknown: true,
	});
	// So may a run whose process was cut off or never printed gjc's envelope.
	respond = async () => {
		throw new Error("request timed out after 300000ms");
	};
	expect(await port.runCompaction(target)).toEqual({ status: "failed", outcomeUnknown: true });
	respond = async () => ({ exitCode: 1, stdout: "", stderr: "killed" });
	expect(await port.runCompaction(target)).toEqual({ status: "failed", outcomeUnknown: true });

	// Other structured CLI failures stay plain failures with their code, but never `answered`:
	// operation_failed covers both a finished compaction failure and a lost reply.
	respond = async () => ({ exitCode: 1, stdout: commandError("operation_failed", "unknown"), stderr: "" });
	expect(await port.runCompaction(target)).toEqual({ status: "failed", code: "operation_failed" });
	// A run that never got a CLI slot never reached gjc.
	respond = async () => {
		throw new GjcCommandQueueTimeoutError(300_000);
	};
	expect(await port.runCompaction(target)).toEqual({ status: "failed", code: "queue_timeout" });

	respond = async () => ({ exitCode: 1, stdout: commandError("unsupported_operation", "not-applied"), stderr: "" });
	expect(await port.runCompaction(target)).toEqual({ status: "unavailable", code: "unsupported_operation" });
});

test("runCompaction on the relay reports whether the host's ordered dispatcher answered", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-port-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database!, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database!, authority, { sessionId: "sdk-1", repo, originKey: "compact", epoch: 0 });
	const cliCalls: string[][] = [];
	const port = new BrokerSessionPort({
		database: database!,
		authority,
		cli: async (args) => {
			cliCalls.push([...args]);
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { started: true } }), stderr: "" };
		},
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	const controls: { operation: string; timeoutMs: number | undefined }[] = [];
	let reply: () => Promise<RelayResponse> = async () => ({ ok: true, result: { started: true } });
	const relay = {
		control: async (operation: string, _input: Record<string, unknown>, options?: { timeoutMs?: number }) => {
			controls.push({ operation, timeoutMs: options?.timeoutMs });
			return await reply();
		},
	} as unknown as TailHandle;
	const target = { sessionId: "sdk-1", repo, originKey: "compact", relay };

	expect(await port.runCompaction(target)).toEqual({ status: "succeeded", answered: true });
	// Straight to the host on the relay, under the whole five-minute budget; no CLI slot.
	expect(controls).toEqual([{ operation: "compaction.run", timeoutMs: 300_000 }]);
	expect(cliCalls).toEqual([]);

	// The dispatcher's own failure for this run (e.g. already compacted) is an answer.
	reply = async () => ({ ok: false, error: { code: "internal", message: "Control operation failed." } });
	expect(await port.runCompaction(target)).toEqual({ status: "failed", code: "internal", answered: true });
	// Refused before ordered dispatch: the run never started and proves nothing about earlier ones.
	for (const code of ["session_quiescing", "not_activated", "operation_not_session_owned", "operation_prohibited"]) {
		reply = async () => ({ ok: false, error: { code, message: "refused" } });
		expect(await port.runCompaction(target)).toEqual({ status: "failed", code });
	}
	reply = async () => ({ ok: false, error: { code: "unknown_operation", message: "unknown" } });
	expect(await port.runCompaction(target)).toEqual({ status: "unavailable", code: "unknown_operation" });

	// No reply: the host may still be compacting.
	reply = async () => {
		throw new RelayRequestTimeoutError("sdk-1", "gw-1", 300_000);
	};
	expect(await port.runCompaction(target)).toEqual({ status: "failed", outcomeUnknown: true });
	reply = async () => {
		throw new RelayClosedError("sdk-1", "stream ended", true);
	};
	expect(await port.runCompaction(target)).toEqual({ status: "failed", outcomeUnknown: true });
	// A frame never written never reached the host.
	reply = async () => {
		throw new RelayClosedError("sdk-1", "relay not open", false);
	};
	expect(await port.runCompaction(target)).toEqual({ status: "failed", code: "relay_unwritten" });
});

test("a permanent model refusal from the real CLI envelope is classified as a refusal; a refused thinking level after model.set is not", async () => {
	home = await mkdtemp(join(tmpdir(), "gajaeway-session-model-refusal-"));
	database = await Store.open(join(home, "gateway.db"));
	const authority = initializeTestBrokerAuthority(database!, join(home, "agent"));
	const repo = join(home, "workspace");
	await createOwnedSessionFixture(database!, authority, { sessionId: "sdk-1", repo, originKey: "model", epoch: 0 });
	// gjc 0.21's public command-error envelope for an unknown preset (2026-11-20 incident).
	const usageRefusal = JSON.stringify({
		schema: "gjc.command-error",
		version: 1,
		ok: false,
		command: ["sdk", "session", "raw", "control"],
		error: {
			code: "usage",
			category: "usage",
			message: "The command arguments are invalid.",
			retryability: "no",
			outcomeCertainty: "not-applied",
			references: [{ kind: "sessionId", value: "sdk-1" }],
		},
		complete: true,
	});
	const run: CliRunner = async (args) => {
		if (args.includes("model.profile.set") || args.includes("thinking.set"))
			return { exitCode: 1, stdout: usageRefusal, stderr: "" };
		if (args.includes("model.set"))
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { changed: true } }), stderr: "" };
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const port = new BrokerSessionPort({
		database: database!,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	const target = { sessionId: "sdk-1", repo };

	const refused = await port.setModel({ ...target, selection: { preset: "@gajae_way_bot" } }).then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(isPermanentRefusal(refused)).toBe(true);
	expect(modelRefusalCode(refused as GjcCliError)).toBe("usage");

	// model.set landed before thinking.set was refused: the live model changed, so this is not "not applied".
	const partial = await port.setModel({ ...target, selection: "provider/model:max" }).then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(partial).toBeInstanceOf(ModelPartiallyAppliedError);
	expect((partial as ModelPartiallyAppliedError).code).toBe("usage");
	expect(isPermanentRefusal(partial)).toBe(false);
});

test("a permanently refused session.create keeps that verdict through sanitization and retires its intent so a corrected bind creates", async () => {
	let createCalls = 0;
	const createKeys: string[] = [];
	const run: CliRunner = async (args) => {
		if (args.includes("session.create")) {
			createCalls++;
			createKeys.push(args[args.indexOf("--idempotency-key") + 1] ?? "");
			const input = JSON.parse(args[args.indexOf("--json-input") + 1] ?? "{}") as { modelPreset?: string };
			if (input.modelPreset === "missing-preset")
				return {
					exitCode: 1,
					stdout: JSON.stringify({
						schema: "gjc.command-error",
						version: 1,
						ok: false,
						command: ["sdk", "session", "raw", "global"],
						error: {
							code: "usage",
							category: "usage",
							message: "The command arguments are invalid. See /Users/someone/.gjc/agent/models.yml",
							retryability: "no",
							outcomeCertainty: "not-applied",
							references: [],
						},
						complete: true,
					}),
					stderr: "",
				};
			return createSuccess("corrected-preset-session");
		}
		if (args.includes("inspect"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					ok: true,
					result: {
						session: { sessionId: args.at(-1), live: true, deleted: false, locator: { cwd: "/tmp/workspace" } },
					},
				}),
				stderr: "",
			};
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const { port, repo, database } = await brokerPortFixture(run);
	const originKey = "telegram/topic/refused-preset";

	const refused = await port.bind({ originKey, epoch: 0, repo, model: { preset: "missing-preset" } }).then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(isPermanentBindFailure(refused)).toBe(true);
	expect(modelRefusalCode(refused as GjcCliError)).toBe("usage");
	expect(database.bindings.getSessionRecord(originKey)?.sessionId).toBeFalsy();

	// The refused create left no pending intent, so a corrected default starts a fresh create.
	await expect(port.bind({ originKey, epoch: 0, repo, model: { preset: "good-preset" } })).resolves.toMatchObject({
		sessionId: "corrected-preset-session",
		epoch: 0,
	});
	expect(createCalls).toBe(2);
	expect(new Set(createKeys).size).toBe(2);
});

test("a permanent refusal while replaying an ambiguous create keeps its original key and request", async () => {
	const createKeys: string[] = [];
	const createPresets: Array<string | undefined> = [];
	let answer: "ambiguous" | "refused" | "created" = "ambiguous";
	const run: CliRunner = async (args) => {
		if (args.includes("session.create")) {
			createKeys.push(args[args.indexOf("--idempotency-key") + 1] ?? "");
			createPresets.push(
				(JSON.parse(args[args.indexOf("--json-input") + 1] ?? "{}") as { modelPreset?: string }).modelPreset,
			);
			if (answer === "created") return createSuccess("replayed-session");
			const refused = answer === "refused";
			return {
				exitCode: 1,
				stdout: JSON.stringify({
					schema: "gjc.command-error",
					version: 1,
					ok: false,
					command: ["sdk", "session", "raw", "global"],
					error: {
						code: refused ? "usage" : "operation_failed",
						category: refused ? "usage" : "operation",
						message: "failure",
						retryability: refused ? "no" : "unknown",
						outcomeCertainty: refused ? "not-applied" : "unknown",
						references: [],
					},
					complete: true,
				}),
				stderr: "",
			};
		}
		if (args.includes("inspect"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					ok: true,
					result: {
						session: { sessionId: args.at(-1), live: true, deleted: false, locator: { cwd: "/tmp/workspace" } },
					},
				}),
				stderr: "",
			};
		throw new Error(`unexpected command ${args.join(" ")}`);
	};
	const { port, repo } = await brokerPortFixture(run);
	const originKey = "telegram/topic/ambiguous-create";

	// The first create may have landed: its key stays pending.
	await expect(port.bind({ originKey, epoch: 0, repo, model: { preset: "a" } })).rejects.toBeInstanceOf(GjcCliError);
	const original = createKeys[0]!;

	// Replaying it (same input) and replacing it (new input) are both refused; neither settles the original attempt.
	answer = "refused";
	const sameInput = await port.bind({ originKey, epoch: 0, repo, model: { preset: "a" } }).then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(isPermanentBindFailure(sameInput)).toBe(true);
	await expect(port.bind({ originKey, epoch: 0, repo, model: { preset: "b" } })).rejects.toBeInstanceOf(GjcCliError);
	expect(createKeys).toEqual([original, original, original]);
	expect(createPresets).toEqual(["a", "a", "a"]);

	// When the broker finally answers the original key, that session is the binding: no replacement was minted.
	answer = "created";
	await expect(port.bind({ originKey, epoch: 0, repo, model: { preset: "a" } })).resolves.toMatchObject({
		sessionId: "replayed-session",
	});
	expect(new Set(createKeys)).toEqual(new Set([original]));
});
