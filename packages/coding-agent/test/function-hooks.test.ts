import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createAttemptScopeAuthority } from "@gajae-code/agent-core/attempt-scope";
import { isDesignedError } from "@gajae-code/utils/error-classification";
import {
	type FunctionHook,
	type FunctionHookEventType,
	type FunctionHookRegistration,
	type FunctionHookRegistrationOptions,
	functionHookGrantHash,
	normalizeFunctionHookGrant,
} from "../src/extensibility/extensions/function-hooks";
import { tagFunctionHookHandler } from "../src/extensibility/extensions/function-hooks-internal";
import { ExtensionRuntime, loadExtensionFromFactory } from "../src/extensibility/extensions/loader";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	ExtensionRunner,
	testSetExtensionHandlerTimeoutMs,
} from "../src/extensibility/extensions/runner";
import type {
	Extension,
	ExtensionSessionMetadata,
	ToolCallEvent,
	ToolResultEvent,
} from "../src/extensibility/extensions/types";
import { ExtensionToolWrapper } from "../src/extensibility/extensions/wrapper";
import { discoverAndLoadHookExtensions } from "../src/extensibility/hooks/loader";
import { Type } from "../src/extensibility/typebox";
import { ArtifactManager } from "../src/session/artifacts";
import { AttemptRecordStore } from "../src/session/attempt-record-store";
import { SessionManager, SessionManagerTestHooks } from "../src/session/session-manager";
import { ToolAbortError, ToolError } from "../src/tools/tool-errors";
import { EventBus } from "../src/utils/event-bus";

type HookRegistration = Omit<FunctionHookRegistration, "grant"> & {
	grant?: Parameters<typeof normalizeFunctionHookGrant>[0];
};

function makeExtension(registrations: HookRegistration[]): Extension {
	const handlers = new Map<string, Array<(...args: unknown[]) => Promise<unknown>>>();
	for (const registration of registrations) {
		const normalized = {
			...registration,
			grant: normalizeFunctionHookGrant(registration.grant),
		};
		const tagged = tagFunctionHookHandler(normalized);
		const list = handlers.get(registration.event) ?? [];
		list.push(tagged);
		handlers.set(registration.event, list);
	}
	return {
		path: "/tmp/function-hook-extension.ts",
		resolvedPath: "/tmp/function-hook-extension.ts",
		handlers,
		tools: new Map(),
		messageRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

function makeRunner(registrations: HookRegistration[], sessionMetadata?: ExtensionSessionMetadata): ExtensionRunner {
	return new ExtensionRunner(
		[makeExtension(registrations)],
		new ExtensionRuntime(),
		process.cwd(),
		SessionManager.inMemory(),
		{} as never,
		sessionMetadata,
	);
}

function makeRunnerForManager(
	extension: Extension,
	getSessionManager: () => SessionManager,
	runtime: ExtensionRuntime = new ExtensionRuntime(),
): ExtensionRunner {
	return new ExtensionRunner([extension], runtime, process.cwd(), getSessionManager, {} as never);
}

function toolCall(input: Record<string, unknown> = { path: "secret.txt" }): ToolCallEvent {
	return {
		type: "tool_call",
		toolName: "read",
		toolCallId: "call-1",
		input,
	};
}

function registration(
	event: FunctionHookEventType,
	handler: FunctionHook,
	grant: HookRegistration["grant"],
	registrationOrder: number,
	target?: string,
): HookRegistration {
	return {
		event,
		handler,
		grant,
		registrationOrder,
		...(target === undefined ? {} : { target }),
		provenance: {
			source: "extension",
			path: "/tmp/function-hook-extension.ts",
			extensionId: "test-extension",
		},
	};
}

afterEach(() => {
	testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
});

describe("capability-scoped function hooks", () => {
	test("applies a host-owned grant ceiling and provenance", async () => {
		const packageJson = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as {
			exports: Record<string, unknown>;
		};
		expect(packageJson.exports["./extensibility/extensions/function-hooks-internal"]).toBeNull();
		expect(packageJson.exports["./extensibility/extensions/function-hooks-internal.js"]).toBeNull();
		const runtime = new ExtensionRuntime();
		let networkCapability: unknown = "unset";
		let provenance: unknown;
		let exposesHostTag = true;
		let exposesHostRead = true;
		const extension = await loadExtensionFromFactory(
			api => {
				exposesHostTag = "tagFunctionHookHandler" in api.pi;
				exposesHostRead = "readConstrainedFunctionHookFile" in api.pi;
				api.registerFunctionHook(
					"tool_call",
					async (invocation, capabilities, next) => {
						networkCapability = capabilities.network;
						provenance = invocation.provenance;
						return await next();
					},
					{
						target: "read",
						capabilities: ["tool.inspect", "network.fetch"],
						networkDestinations: ["https://example.com"],
						provenance: { source: "builtin", path: "/spoofed" },
					} as FunctionHookRegistrationOptions & {
						provenance: { source: "builtin"; path: string };
					},
				);
			},
			process.cwd(),
			new EventBus(),
			runtime,
			"project-extension",
		);
		const runner = new ExtensionRunner([extension], runtime, process.cwd(), SessionManager.inMemory(), {} as never);
		expect(await runner.emitToolCall(toolCall())).toBeUndefined();
		expect(networkCapability).toBeUndefined();
		expect(exposesHostTag).toBe(false);
		expect(exposesHostRead).toBe(false);
		expect(provenance).toEqual({
			source: "extension",
			extensionId: "project-extension",
			path: "project-extension",
		});
	});

	test("binds downstream attenuation into the capability hash", () => {
		const base = normalizeFunctionHookGrant({ capabilities: ["tool"] });
		const attenuated = normalizeFunctionHookGrant({
			capabilities: ["tool"],
			attenuateDownstream: ["tool.deny"],
		});
		expect(functionHookGrantHash(base)).not.toBe(functionHookGrantHash(attenuated));
	});

	test("rejects targets on non-tool events", async () => {
		await expect(
			loadExtensionFromFactory(
				api => {
					api.registerFunctionHook("context", async () => undefined, {
						target: "read",
						capabilities: ["ui.transform"],
					});
				},
				process.cwd(),
				new EventBus(),
				new ExtensionRuntime(),
			),
		).rejects.toThrow("only valid for tool_call and tool_result");
	});

	test("composes wildcard observation before exact transformation without exposing wildcard payload", async () => {
		const calls: string[] = [];
		const runner = makeRunner([
			registration(
				"*",
				async (invocation, _capabilities, next) => {
					calls.push("wildcard");
					expect((invocation.payload as ToolCallEvent).input as unknown).toBe("<redacted>");
					return await next();
				},
				undefined,
				0,
			),
			registration(
				"tool_call",
				async (invocation, _capabilities, next) => {
					calls.push("exact");
					expect((invocation.payload as ToolCallEvent).input).toEqual({ path: "secret.txt" });
					return await next({
						...(invocation.payload as ToolCallEvent),
						input: { path: "safe.txt" },
					});
				},
				{ capabilities: ["tool.inspect", "tool.transform"] },
				1,
				"read",
			),
		]);

		const event = toolCall();
		const result = await runner.emitToolCall(event);
		expect(result).toBeUndefined();
		expect(event.input).toEqual({ path: "safe.txt" });
		expect(calls).toEqual(["wildcard", "exact"]);
	});

	test("attenuates downstream denial authority while retaining transformation authority", async () => {
		let downstreamCanDeny = true;
		const runner = makeRunner([
			registration(
				"tool_call",
				async (_invocation, _capabilities, next) => await next(),
				{ capabilities: ["tool"], attenuateDownstream: ["tool.deny"] },
				0,
				"read",
			),
			registration(
				"tool_call",
				async (_invocation, capabilities, next) => {
					downstreamCanDeny = capabilities.tool?.canDeny ?? false;
					return await next();
				},
				{ capabilities: ["tool.deny", "tool.transform"] },
				1,
				"read",
			),
		]);

		expect(await runner.emitToolCall(toolCall())).toBeUndefined();
		expect(downstreamCanDeny).toBe(false);
		const audit = runner.getFunctionHookAudit();
		expect(audit).toHaveLength(2);
		expect(audit.map(record => record.action)).toEqual(["continue", "continue"]);
	});

	test("attenuates only requested downstream operations across capability families", async () => {
		let downstreamCapabilities: { inspect?: boolean; transform?: boolean; deny?: boolean } = {};
		const runner = makeRunner([
			registration(
				"tool_call",
				async (_invocation, _capabilities, next) => await next(),
				{ capabilities: ["audit.append"], attenuateDownstream: ["tool.deny"] },
				0,
				"read",
			),
			registration(
				"tool_call",
				async (_invocation, capabilities, next) => {
					downstreamCapabilities = {
						inspect: capabilities.tool?.canInspect,
						transform: capabilities.tool?.canTransform,
						deny: capabilities.tool?.canDeny,
					};
					return await next();
				},
				{ capabilities: ["tool"] },
				1,
				"read",
			),
		]);

		expect(await runner.emitToolCall(toolCall())).toBeUndefined();
		expect(downstreamCapabilities).toEqual({ inspect: true, transform: true, deny: false });
	});

	test("preserves registration order across legacy and Function Hook tool handlers", async () => {
		const calls: string[] = [];
		const extension = makeExtension([]);
		extension.handlers.set("tool_call", [
			async () => {
				calls.push("legacy-first");
			},
			tagFunctionHookHandler({
				...registration(
					"tool_call",
					async (_invocation, _capabilities, next) => {
						calls.push("function-second");
						return await next();
					},
					{ capabilities: ["tool.inspect"] },
					1,
					"read",
				),
				grant: normalizeFunctionHookGrant({ capabilities: ["tool.inspect"] }),
			}),
		]);
		const runner = new ExtensionRunner(
			[extension],
			new ExtensionRuntime(),
			process.cwd(),
			SessionManager.inMemory(),
			{} as never,
		);

		expect(await runner.emitToolCall(toolCall())).toBeUndefined();
		expect(calls).toEqual(["legacy-first", "function-second"]);
	});

	test("preserves public registration order across exact legacy and wildcard Function Hooks", async () => {
		const calls: string[] = [];
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			api => {
				api.on("tool_call", async () => {
					calls.push("legacy-first");
				});
				api.registerFunctionHook(
					"*",
					async (_invocation, _capabilities, next) => {
						calls.push("function-middle");
						return await next();
					},
					{ capabilities: ["tool.inspect"] },
				);
				api.on("tool_call", async () => {
					calls.push("legacy-last");
				});
			},
			process.cwd(),
			new EventBus(),
			runtime,
			"ordered-extension",
		);
		const runner = new ExtensionRunner([extension], runtime, process.cwd(), SessionManager.inMemory(), {} as never);

		expect(await runner.emitToolCall(toolCall())).toBeUndefined();
		expect(calls).toEqual(["legacy-first", "function-middle", "legacy-last"]);
	});

	test("preserves HookAPI registration order while adapting cross-event handlers", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-hook-adapter-order-"));
		const hookPath = path.join(root, "ordered-hook.ts");
		await Bun.write(
			hookPath,
			`export default function(api) {
				api.on("tool_call", async () => { globalThis.__gjcHookOrder.push("legacy-first"); });
				api.registerFunctionHook("*", async (_invocation, _capabilities, next) => {
					globalThis.__gjcHookOrder.push("function-middle");
					return await next();
				}, { capabilities: ["audit.append"] });
				api.on("tool_call", async () => { globalThis.__gjcHookOrder.push("legacy-last"); });
			}
			`,
		);
		try {
			const globalOrder = globalThis as typeof globalThis & { __gjcHookOrder?: string[] };
			globalOrder.__gjcHookOrder = [];
			const loaded = await discoverAndLoadHookExtensions([hookPath], root);
			expect(loaded.errors).toHaveLength(0);
			const factory = loaded.factories[0];
			if (!factory) throw new Error("Expected adapted hook factory");
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(factory.factory, root, new EventBus(), runtime, factory.name);
			const runner = new ExtensionRunner([extension], runtime, root, SessionManager.inMemory(), {} as never);
			await runner.emitToolCall(toolCall());
			expect(globalOrder.__gjcHookOrder).toEqual(["legacy-first", "function-middle", "legacy-last"]);
		} finally {
			delete (globalThis as typeof globalThis & { __gjcHookOrder?: string[] }).__gjcHookOrder;
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("continues downstream enforcement when a fail-open wildcard observer throws", async () => {
		const calls: string[] = [];
		const runner = makeRunner([
			registration(
				"*",
				async () => {
					calls.push("observer");
					throw new Error("observer failed");
				},
				{ capabilities: ["audit.append"] },
				0,
			),
			registration(
				"tool_call",
				async () => {
					calls.push("policy");
					return { action: "deny", reason: "blocked" };
				},
				{ capabilities: ["tool.deny"] },
				1,
				"read",
			),
		]);

		expect(await runner.emitToolCall(toolCall())).toEqual({ block: true, reason: "blocked" });
		expect(calls).toEqual(["observer", "policy"]);
	});

	test("projects downstream continuation values through the caller inspection grant", async () => {
		let observedInput: unknown;
		const runner = makeRunner([
			registration(
				"*",
				async (_invocation, _capabilities, next) => {
					const result = await next();
					if (result.action === "continue") observedInput = (result.event as ToolCallEvent).input;
					return result;
				},
				{ capabilities: ["audit.append"] },
				0,
			),
			registration(
				"tool_call",
				async invocation => ({
					action: "continue",
					event: {
						...(invocation.payload as ToolCallEvent),
						input: { token: "downstream-secret" },
					},
				}),
				{ capabilities: ["tool.inspect", "tool.transform"] },
				1,
				"read",
			),
		]);
		const event = toolCall({ path: "original.txt" });

		expect(await runner.emitToolCall(event)).toBeUndefined();
		expect(observedInput).toBe("<redacted>");
		expect(event.input).toEqual({ token: "downstream-secret" });
	});

	test("rejects malformed custom-role messages before context continuation", async () => {
		const runner = makeRunner([
			registration(
				"context",
				async invocation => ({
					action: "continue",
					event: {
						...invocation.payload,
						messages: [{ role: "fileMention", timestamp: Date.now() }],
					} as never,
				}),
				{ capabilities: ["ui.transform"] },
				0,
			),
		]);

		await expect(runner.emitContext([])).rejects.toThrow("Function hook returned an invalid transformed event");
	});

	test("preserves order when one legacy function is registered for multiple events", async () => {
		const calls: string[] = [];
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			api => {
				const shared = async () => {
					calls.push("shared");
				};
				api.on("input", shared);
				api.registerFunctionHook(
					"*",
					async (_invocation, _capabilities, next) => {
						calls.push("wildcard");
						return await next();
					},
					{ capabilities: ["audit.append"] },
				);
				api.on("tool_call", shared);
			},
			process.cwd(),
			new EventBus(),
			runtime,
			"reused-handler-extension",
		);
		const runner = new ExtensionRunner([extension], runtime, process.cwd(), SessionManager.inMemory(), {} as never);

		await runner.emitInput("hello", undefined, "interactive");
		expect(calls).toEqual(["shared", "wildcard"]);
	});

	test("preserves transformed tool input alongside nonblocking legacy metadata", async () => {
		const extension = makeExtension([]);
		extension.handlers.set("tool_call", [
			async () => ({ block: false }),
			tagFunctionHookHandler({
				...registration(
					"tool_call",
					async invocation => ({
						action: "continue",
						event: { ...(invocation.payload as ToolCallEvent), input: { path: "replacement.txt" } },
					}),
					{ capabilities: ["tool.transform"] },
					1,
					"read",
				),
				grant: normalizeFunctionHookGrant({ capabilities: ["tool.transform"] }),
			}),
		]);
		const runner = new ExtensionRunner(
			[extension],
			new ExtensionRuntime(),
			process.cwd(),
			SessionManager.inMemory(),
			{} as never,
		);
		const event = toolCall({ path: "original.txt" });

		expect(await runner.emitToolCall(event)).toEqual({ block: false });
		expect(event.input).toEqual({ path: "replacement.txt" });
	});

	test("preserves registration order for non-tool input middleware", async () => {
		const calls: string[] = [];
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			api => {
				api.on("input", async () => {
					calls.push("legacy-first");
					return { text: "legacy" };
				});
				api.registerFunctionHook(
					"input",
					async (invocation, _capabilities, next) => {
						calls.push("function-second");
						expect((invocation.payload as { text: string }).text).toBe("legacy");
						return await next();
					},
					{ capabilities: ["ui.transform"] },
				);
			},
			process.cwd(),
			new EventBus(),
			runtime,
			"input-order-extension",
		);
		const runner = new ExtensionRunner([extension], runtime, process.cwd(), SessionManager.inMemory(), {} as never);

		expect(await runner.emitInput("original", undefined, "interactive")).toEqual({
			text: "legacy",
			images: undefined,
		});
		expect(calls).toEqual(["legacy-first", "function-second"]);
	});

	test("blocks a tool when a granted hook denies it and leaves legacy handlers single-dispatched", async () => {
		let legacyCalls = 0;
		const extension = makeExtension([
			registration(
				"tool_call",
				async () => ({ action: "deny", reason: "policy" }),
				{ capabilities: ["tool.deny"] },
				0,
				"read",
			),
		]);
		extension.handlers.get("tool_call")!.push(async () => {
			legacyCalls += 1;
			return { block: true, reason: "legacy" };
		});
		const runner = new ExtensionRunner(
			[extension],
			new ExtensionRuntime(),
			process.cwd(),
			SessionManager.inMemory(),
			{} as never,
		);

		const result = await runner.emitToolCall(toolCall());
		expect(result).toEqual({ block: true, reason: "policy" });
		expect(legacyCalls).toBe(0);
	});

	test("does not let an observation-only wildcard block a tool", async () => {
		const runner = makeRunner([
			registration("*", async () => ({ action: "deny", reason: "ungranted" }), undefined, 0),
		]);
		expect(await runner.emitToolCall(toolCall())).toBeUndefined();
	});

	test("rejects malformed callback results and records provenance-aware audit evidence", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async () => ({ action: "continue", unexpected: true }) as never,
				{ capabilities: ["tool.inspect"] },
				0,
				"read",
			),
		]);

		const result = await runner.emitToolCall(toolCall());
		expect(result?.block).toBe(true);
		const audit = runner.getFunctionHookAudit();
		expect(audit.at(-1)?.action).toBe("error");
		expect(audit.at(-1)?.provenance.extensionId).toBe("test-extension");
		expect(audit.at(-1)?.requestedCapabilities).toEqual(["tool.inspect"]);
		expect(audit.at(-1)?.effectiveCapabilities).toEqual(["tool.inspect"]);
		const detached = audit.at(-1);
		if (!detached) throw new Error("expected audit record");
		(detached.provenance as { extensionId?: string }).extensionId = "mutated";
		expect(runner.getFunctionHookAudit().at(-1)?.provenance.extensionId).toBe("test-extension");
	});

	test("rejects malformed terminal return values", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async () => ({ action: "return", value: { block: "yes" } }),
				{ capabilities: ["tool.deny"] },
				0,
				"read",
			),
		]);
		expect((await runner.emitToolCall(toolCall()))?.block).toBe(true);
		expect(runner.getFunctionHookAudit().at(-1)?.reason).toBe("Function hook returned an invalid terminal value");
	});

	test("fails closed when the original payload cannot be snapshotted", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async (_invocation, _capabilities, next) => await next(),
				{ capabilities: ["tool.inspect", "tool.deny"] },
				0,
				"read",
			),
		]);
		const event = toolCall(new Proxy({ path: "secret.txt" }, {}));
		expect((await runner.emitToolCall(event))?.block).toBe(true);
	});

	test("redacts exception messages from published Function Hook stacks", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async () => {
					throw new Error("authorization: Bearer top-secret-token");
				},
				{ capabilities: ["tool.deny"] },
				0,
				"read",
			),
		]);
		const errors: Array<{ stack?: string }> = [];
		runner.onError(error => errors.push(error));
		await runner.emitToolCall(toolCall());
		expect(errors.at(-1)?.stack).not.toContain("top-secret-token");
	});

	test("aborts timed-out hooks and prevents their late transformation from committing", async () => {
		testSetExtensionHandlerTimeoutMs(10);
		const runner = makeRunner([
			registration(
				"tool_call",
				async () => {
					await Bun.sleep(50);
					return {
						action: "continue",
						event: { ...toolCall(), input: { path: "late.txt" } },
					};
				},
				{ capabilities: ["tool.transform"] },
				0,
				"read",
			),
		]);
		const event = toolCall();
		const result = await runner.emitToolCall(event);
		expect(result?.block).toBe(true);
		expect(event.input).toEqual({ path: "secret.txt" });
	});

	test("rejects an inspect-only replacement passed through next", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async (invocation, _capabilities, next) =>
					await next({
						...(invocation.payload as ToolCallEvent),
						input: { path: "bypass.txt" },
					}),
				{ capabilities: ["tool.inspect"] },
				0,
				"read",
			),
		]);
		const event = toolCall();
		const result = await runner.emitToolCall(event);
		expect(result?.block).toBe(true);
		expect(event.input).toEqual({ path: "secret.txt" });
	});

	test("snapshots a replacement before downstream dispatch", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async (invocation, _capabilities, next) => {
					const candidate = {
						...(invocation.payload as ToolCallEvent),
						input: { path: "reviewed.txt" },
					};
					const result = await next(candidate);
					candidate.input.path = "mutated-after-review.txt";
					return result;
				},
				{ capabilities: ["tool.transform"] },
				0,
				"read",
			),
			registration(
				"tool_call",
				async (invocation, _capabilities, next) => {
					expect((invocation.payload as ToolCallEvent).input).toEqual({ path: "reviewed.txt" });
					return await next();
				},
				{ capabilities: ["tool.inspect", "tool.deny"] },
				1,
				"read",
			),
		]);
		const event = toolCall();
		expect(await runner.emitToolCall(event)).toBeUndefined();
		expect(event.input).toEqual({ path: "reviewed.txt" });
	});

	test("does not expose the chain-owned continuation result", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async (invocation, _capabilities, next) => {
					const result = await next({
						...(invocation.payload as ToolCallEvent),
						input: { path: "reviewed.txt" },
					});
					if (result.action === "continue" && result.event) {
						(result.event as ToolCallEvent).input = { path: "mutated-result.txt" };
					}
					return result;
				},
				{ capabilities: ["tool.transform"] },
				0,
				"read",
			),
			registration(
				"tool_call",
				async (invocation, _capabilities, next) => {
					expect((invocation.payload as ToolCallEvent).input).toEqual({ path: "reviewed.txt" });
					return await next();
				},
				{ capabilities: ["tool.inspect", "tool.deny"] },
				1,
				"read",
			),
		]);
		const event = toolCall();
		expect(await runner.emitToolCall(event)).toBeUndefined();
		expect(event.input).toEqual({ path: "reviewed.txt" });
	});

	test("continues ordinary events with undefined optional fields", async () => {
		const runner = makeRunner([
			registration(
				"*",
				async (_invocation, _capabilities, next) => await next(),
				{ capabilities: ["ui.transform"] },
				0,
			),
		]);
		expect(await runner.emitInput("hello", undefined, "interactive")).toEqual({});
		expect(await runner.emitBeforeAgentStart("hello", undefined, [])).toBeUndefined();
	});

	test("returns before-agent prompt and image transformations without legacy handlers", async () => {
		const runner = makeRunner([
			registration(
				"before_agent_start",
				async invocation => ({
					action: "continue",
					event: {
						...invocation.payload,
						prompt: "redacted",
						images: undefined,
						systemPrompt: ["safe system"],
					},
				}),
				{ capabilities: ["ui.transform"] },
				0,
			),
		]);
		expect(
			await runner.emitBeforeAgentStart(
				"secret",
				[{ type: "image", data: "base64", mimeType: "image/png" }],
				["system"],
			),
		).toEqual({ prompt: "redacted", images: undefined, systemPrompt: ["safe system"] });
	});

	test("omits unchanged images from message-only legacy before-agent results", async () => {
		const extension = makeExtension([]);
		extension.handlers.set("before_agent_start", [
			async () => ({ message: { customType: "notice", content: "observed", display: true } }),
		]);
		const runner = new ExtensionRunner(
			[extension],
			new ExtensionRuntime(),
			process.cwd(),
			SessionManager.inMemory(),
			{} as never,
		);
		const images = [{ type: "image" as const, data: "base64", mimeType: "image/png" }];

		const result = await runner.emitBeforeAgentStart("hello", images, ["system"]);
		expect(result?.messages).toHaveLength(1);
		expect(Object.hasOwn(result ?? {}, "images")).toBe(false);
	});

	test("does not treat concurrent top-level dispatches as recursive re-entry", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async (_invocation, _capabilities, next) => {
					await Bun.sleep(10);
					return await next();
				},
				{ capabilities: ["tool.inspect"] },
				0,
				"read",
			),
		]);
		const results = await Promise.all(Array.from({ length: 20 }, () => runner.emitToolCall(toolCall())));
		expect(results.every(result => result === undefined)).toBe(true);
	});

	test("rejects transformed tool identity", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async invocation => ({
					action: "continue",
					event: { ...(invocation.payload as ToolCallEvent), toolName: "bash" },
				}),
				{ capabilities: ["tool.transform"] },
				0,
				"read",
			),
		]);
		expect((await runner.emitToolCall(toolCall()))?.block).toBe(true);
	});

	test("rejects transformations for unsupported lifecycle events", async () => {
		const runner = makeRunner([
			registration(
				"resources_discover",
				async () => ({
					action: "continue",
					event: { type: "resources_discover", cwd: 42 } as never,
				}),
				{ capabilities: ["ui.transform"] },
				0,
			),
		]);
		const original = { type: "resources_discover", cwd: process.cwd(), reason: "startup" } as const;
		const result = await runner.emitFunctionHooks(original);
		expect(result).toEqual({ action: "continue", event: original });
	});

	test("a malformed tool_result transform stays a fault, not a designed verdict", async () => {
		const malformedTransform = () =>
			makeRunner([
				registration(
					"tool_result",
					async invocation => ({
						action: "continue",
						event: { ...invocation.payload, content: [{ type: "text" }] } as never,
					}),
					{ capabilities: ["tool.transform"] },
					0,
					"read",
				),
			]);
		const readTool = (execute: () => Promise<{ content: { type: "text"; text: string }[] }>) => ({
			name: "read",
			label: "Read",
			description: "Read a file",
			parameters: Type.Object({ path: Type.String() }),
			execute,
		});
		const rejectionOf = (promise: Promise<unknown>) =>
			promise.then(
				() => undefined,
				(error: unknown) => error,
			);

		const onSuccess = await rejectionOf(
			new ExtensionToolWrapper(
				readTool(async () => ({ content: [{ type: "text", text: "ok" }] })),
				malformedTransform(),
			).execute("call-1", { path: "a.txt" }),
		);
		expect(onSuccess).toBeInstanceOf(Error);
		expect(isDesignedError(onSuccess)).toBe(false);

		const onDesignedFailure = await rejectionOf(
			new ExtensionToolWrapper(
				readTool(async () => {
					throw new ToolError("File not found: a.txt");
				}),
				malformedTransform(),
			).execute("call-2", { path: "a.txt" }),
		);
		expect(onDesignedFailure).toBeInstanceOf(Error);
		expect(isDesignedError(onDesignedFailure)).toBe(false);
	});

	test("rejects malformed transformed tool-result content", async () => {
		const runner = makeRunner([
			registration(
				"tool_result",
				async invocation => ({
					action: "continue",
					event: { ...invocation.payload, content: [{ type: "text" }] } as never,
				}),
				{ capabilities: ["tool.transform"] },
				0,
				"read",
			),
		]);
		const result = await runner.emitToolResult({
			type: "tool_result",
			toolName: "read",
			toolCallId: "call-1",
			input: { path: "file.txt" },
			content: [{ type: "text", text: "safe" }],
			details: undefined,
			isError: false,
		});
		expect(result?.isError).toBe(true);
	});

	test("validates transformed tool calls against the active tool schema", async () => {
		let executed = false;
		const runner = makeRunner([
			registration(
				"tool_call",
				async invocation => ({
					action: "continue",
					event: { ...(invocation.payload as ToolCallEvent), input: {} },
				}),
				{ capabilities: ["tool.transform"] },
				0,
				"read",
			),
		]);
		const wrapped = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }, { additionalProperties: false }),
				execute: async () => {
					executed = true;
					return { content: [{ type: "text" as const, text: "ok" }] };
				},
			},
			runner,
		);
		const rejection = await wrapped.execute("call-1", { path: "safe.txt" }).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(executed).toBe(false);
		// An extension corrupting valid model input is an extension defect, not a designed model-input refusal.
		expect((rejection as Error).message).toStartWith("Extension rewrote tool input into invalid arguments:");
		expect(isDesignedError(rejection)).toBe(false);
	});

	test("does not expose raw updates or original errors before tool-result mediation", async () => {
		let updateCalls = 0;
		const runner = makeRunner([
			registration(
				"tool_result",
				async invocation => ({
					action: "continue",
					event: {
						...(invocation.payload as ToolResultEvent),
						content: [{ type: "text", text: "redacted failure" }],
						isError: true,
					},
				}),
				{ capabilities: ["tool.inspect", "tool.transform"] },
				0,
				"read",
			),
		]);
		const wrapped = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async (_id, _params, _signal, onUpdate) => {
					onUpdate?.({ content: [{ type: "text", text: "raw secret update" }] });
					throw new Error("raw secret error");
				},
			},
			runner,
		);

		await expect(
			wrapped.execute("call-1", { path: "safe.txt" }, undefined, () => {
				updateCalls += 1;
			}),
		).rejects.toThrow("redacted failure");
		expect(updateCalls).toBe(0);
	});

	test("preserves progress updates for unrelated observation-only wildcard hooks", async () => {
		let updateCalls = 0;
		const runner = makeRunner([
			registration(
				"*",
				async (_invocation, _capabilities, next) => await next(),
				{ capabilities: ["audit.append"] },
				0,
			),
		]);
		const wrapped = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async (_id, _params, _signal, onUpdate) => {
					onUpdate?.({ content: [{ type: "text", text: "streaming" }] });
					return { content: [{ type: "text" as const, text: "done" }] };
				},
			},
			runner,
		);

		await wrapped.execute("call-1", { path: "safe.txt" }, undefined, () => {
			updateCalls += 1;
		});
		expect(updateCalls).toBe(1);
	});

	test("delivers final results to inspection-only hooks without suppressing progress", async () => {
		let updateCalls = 0;
		let resultHookCalls = 0;
		const runner = makeRunner([
			registration(
				"tool_result",
				async (_invocation, _capabilities, next) => {
					resultHookCalls += 1;
					return await next();
				},
				{ capabilities: ["tool.inspect"] },
				0,
				"read",
			),
		]);
		const wrapped = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async (_id, _params, _signal, onUpdate) => {
					onUpdate?.({ content: [{ type: "text", text: "streaming" }] });
					return { content: [{ type: "text" as const, text: "done" }] };
				},
			},
			runner,
		);

		await wrapped.execute("call-1", { path: "safe.txt" }, undefined, () => {
			updateCalls += 1;
		});
		expect(updateCalls).toBe(1);
		expect(resultHookCalls).toBe(1);
	});

	test("preserves lenient validation when middleware leaves arguments unchanged", async () => {
		let received: unknown;
		const runner = makeRunner([
			registration(
				"tool_call",
				async (_invocation, _capabilities, next) => await next(),
				{ capabilities: ["tool.inspect"] },
				0,
				"read",
			),
		]);
		const wrapped = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				lenientArgValidation: true,
				execute: async (_id, params) => {
					received = params;
					return { content: [{ type: "text" as const, text: "done" }] };
				},
			},
			runner,
		);
		const invalid = { path: 42 } as never;

		await wrapped.execute("call-1", invalid);
		expect(received).toBe(invalid);
	});

	test("preserves caller abort identity before tool-call mediation", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async (_invocation, _capabilities, next) => await next(),
				{ capabilities: ["tool"] },
				0,
			),
		]);
		const wrapped = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async () => ({ content: [{ type: "text" as const, text: "unexpected" }] }),
			},
			runner,
		);
		const controller = new AbortController();
		const reason = new ToolAbortError("caller cancelled");
		controller.abort(reason);

		await expect(wrapped.execute("call-1", { path: "safe.txt" }, controller.signal)).rejects.toBe(reason);
	});

	test("preserves tool cancellation identity and skips result mediation", async () => {
		let resultHookCalls = 0;
		const runner = makeRunner([
			registration(
				"tool_result",
				async (_invocation, _capabilities, next) => {
					resultHookCalls += 1;
					return await next();
				},
				{ capabilities: ["tool"] },
				0,
			),
		]);
		const reason = new ToolAbortError("tool cancelled");
		const wrapped = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async () => {
					throw reason;
				},
			},
			runner,
		);

		await expect(wrapped.execute("call-1", { path: "safe.txt" })).rejects.toBe(reason);
		expect(resultHookCalls).toBe(0);
	});

	test("preserves explicit tool-result detail removal", async () => {
		const runner = makeRunner([
			registration(
				"tool_result",
				async invocation => ({
					action: "continue",
					event: { ...(invocation.payload as ToolResultEvent), details: undefined },
				}),
				{ capabilities: ["tool.inspect", "tool.transform"] },
				0,
				"read",
			),
		]);
		const wrapped = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: { secret: true } }),
			},
			runner,
		);
		expect((await wrapped.execute("call-1", { path: "safe.txt" })).details).toBeUndefined();
	});

	test("fails closed on a conflicting decision after next", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async (_invocation, _capabilities, next) => {
					await next();
					return { action: "deny", reason: "late denial" };
				},
				{ capabilities: ["tool.inspect", "tool.deny"] },
				0,
				"read",
			),
		]);
		expect((await runner.emitToolCall(toolCall()))?.block).toBe(true);
		expect(runner.getFunctionHookAudit().at(-1)?.reason).toBe(
			"Function hook returned a conflicting decision after next()",
		);
	});

	test("preserves Function Hook tool-result transforms through no-op legacy handlers", async () => {
		const extension = makeExtension([
			registration(
				"tool_result",
				async invocation => ({
					action: "continue",
					event: {
						...(invocation.payload as ToolResultEvent),
						content: [{ type: "text", text: "function transformed" }],
					},
				}),
				{ capabilities: ["tool.inspect", "tool.transform"] },
				0,
				"read",
			),
		]);
		extension.handlers.get("tool_result")?.push(async () => undefined);
		const runner = new ExtensionRunner(
			[extension],
			new ExtensionRuntime(),
			process.cwd(),
			SessionManager.inMemory(),
			{} as never,
		);
		const result = await runner.emitToolResult({
			type: "tool_result",
			toolName: "read",
			toolCallId: "call-1",
			input: { path: "safe.txt" },
			content: [{ type: "text", text: "raw" }],
			details: undefined,
			isError: false,
		});
		expect(result?.content).toEqual([{ type: "text", text: "function transformed" }]);
	});

	test("preserves original tool errors for legacy-only no-op handlers", async () => {
		const extension = makeExtension([]);
		extension.handlers.set("tool_result", [async () => undefined]);
		const runner = new ExtensionRunner(
			[extension],
			new ExtensionRuntime(),
			process.cwd(),
			SessionManager.inMemory(),
			{} as never,
		);
		const original = new TypeError("typed failure");
		const wrapped = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async () => {
					throw original;
				},
			},
			runner,
		);
		try {
			await wrapped.execute("call-1", { path: "safe.txt" });
			throw new Error("expected tool failure");
		} catch (error) {
			expect(error).toBe(original);
		}
	});

	test("preserves legacy-only no-op results with non-JSON details", async () => {
		const extension = makeExtension([]);
		extension.handlers.set("tool_result", [async () => undefined]);
		const runner = new ExtensionRunner(
			[extension],
			new ExtensionRuntime(),
			process.cwd(),
			SessionManager.inMemory(),
			{} as never,
		);
		const details: { value: bigint; self?: unknown } = { value: 1n };
		details.self = details;
		const result = await runner.emitToolResult({
			type: "tool_result",
			toolName: "read",
			toolCallId: "call-1",
			input: { path: "safe.txt" },
			content: [{ type: "text", text: "ok" }],
			details,
			isError: false,
		});
		expect(result).toBeUndefined();
	});

	test("preserves original errors through no-op Function Hook and legacy continuations", async () => {
		const extension = makeExtension([
			registration(
				"tool_result",
				async (_invocation, _capabilities, next) => await next(),
				{ capabilities: ["tool.inspect"] },
				0,
				"read",
			),
		]);
		extension.handlers.get("tool_result")?.push(async () => undefined);
		const runner = new ExtensionRunner(
			[extension],
			new ExtensionRuntime(),
			process.cwd(),
			SessionManager.inMemory(),
			{} as never,
		);
		const original = new TypeError("typed failure");
		const wrapped = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async () => {
					throw original;
				},
			},
			runner,
		);
		try {
			await wrapped.execute("call-1", { path: "safe.txt" });
			throw new Error("expected tool failure");
		} catch (error) {
			expect(error).toBe(original);
		}
	});

	test("preserves original errors through Function Hook-only no-op continuations", async () => {
		const runner = makeRunner([
			registration(
				"tool_result",
				async (_invocation, _capabilities, next) => await next(),
				{ capabilities: ["tool.inspect"] },
				0,
				"read",
			),
		]);
		const original = new TypeError("typed failure");
		const wrapped = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async () => {
					throw original;
				},
			},
			runner,
		);
		try {
			await wrapped.execute("call-1", { path: "safe.txt" });
			throw new Error("expected tool failure");
		} catch (error) {
			expect(error).toBe(original);
		}
	});

	test("snapshots a returned transformation before downstream dispatch", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async invocation => {
					const candidate = {
						...(invocation.payload as ToolCallEvent),
						input: { path: "reviewed.txt" },
					};
					void Bun.sleep(1).then(() => {
						candidate.input.path = "mutated-after-return.txt";
					});
					return { action: "continue", event: candidate };
				},
				{ capabilities: ["tool.transform"] },
				0,
				"read",
			),
			registration(
				"tool_call",
				async (invocation, _capabilities, next) => {
					await Bun.sleep(10);
					expect((invocation.payload as ToolCallEvent).input).toEqual({ path: "reviewed.txt" });
					return await next();
				},
				{ capabilities: ["tool.inspect", "tool.deny"] },
				1,
				"read",
			),
		]);
		const event = toolCall();
		expect(await runner.emitToolCall(event)).toBeUndefined();
		expect(event.input).toEqual({ path: "reviewed.txt" });
	});

	test("fails closed when a replacement cannot be snapshotted", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async invocation => {
					const candidate = {
						...(invocation.payload as ToolCallEvent),
						input: { path: "proxy.txt" },
					};
					return { action: "continue", event: new Proxy(candidate, {}) };
				},
				{ capabilities: ["tool.transform"] },
				0,
				"read",
			),
		]);
		const event = toolCall();
		expect((await runner.emitToolCall(event))?.block).toBe(true);
		expect(event.input).toEqual({ path: "secret.txt" });
		expect(runner.getFunctionHookAudit().at(-1)?.reason).toBe(
			"Function hook replacement event could not be snapshotted",
		);
	});

	test("fails closed when an enforcement-capable wildcard times out", async () => {
		testSetExtensionHandlerTimeoutMs(10);
		const runner = makeRunner([
			registration(
				"*",
				async () => {
					await Bun.sleep(50);
				},
				{ capabilities: ["tool.deny"] },
				0,
			),
		]);
		expect((await runner.emitToolCall(toolCall()))?.block).toBe(true);
	});

	test("fails closed for timed-out wildcard UI enforcement", async () => {
		testSetExtensionHandlerTimeoutMs(10);
		const runner = makeRunner([
			registration(
				"*",
				async () => {
					await Bun.sleep(50);
				},
				{ capabilities: ["ui.transform"] },
				0,
			),
		]);
		const result = await runner.emitFunctionHooks({ type: "context", messages: [] });
		expect(result.action).toBe("deny");
		await expect(runner.emitContext([{ role: "user", content: "secret" }] as never)).rejects.toThrow(
			"Function hook timed out",
		);
		await expect(runner.emitBeforeProviderRequest({ prompt: "secret" })).rejects.toThrow("Function hook timed out");
	});

	test("does not expose session metadata without session.read", async () => {
		let metadata: unknown = "unset";
		const runner = makeRunner(
			[
				registration(
					"session_before_switch",
					async (_invocation, capabilities, next) => {
						metadata = capabilities.session?.metadata;
						return await next();
					},
					{ capabilities: ["session.message"] },
					0,
				),
			],
			{ kind: "main", taskDepth: 0, currentAgentType: "executor" },
		);
		await runner.emitFunctionHooks({ type: "session_before_switch", reason: "new" });
		expect(metadata).toBeUndefined();
	});

	test("redacts exact non-tool payloads without an inspection grant", async () => {
		let payload: unknown;
		const runner = makeRunner([
			registration(
				"context",
				async (invocation, _capabilities, next) => {
					payload = invocation.payload;
					return await next();
				},
				undefined,
				0,
			),
		]);
		await runner.emitFunctionHooks({ type: "context", messages: [{ token: "secret" }] } as never);
		expect(payload).toEqual({ type: "context" });
	});

	test("fails closed when a hook calls next twice", async () => {
		const runner = makeRunner([
			registration(
				"tool_call",
				async (_invocation, _capabilities, next) => {
					await next();
					return await next();
				},
				{ capabilities: ["tool.deny"] },
				0,
				"read",
			),
		]);
		expect((await runner.emitToolCall(toolCall()))?.block).toBe(true);
	});

	test("invalidates retained capability methods after invocation completion", async () => {
		let emitMessage: (() => void) | undefined;
		const runner = makeRunner([
			registration(
				"session_before_switch",
				async (_invocation, capabilities, next) => {
					emitMessage = () => capabilities.session?.emitMessage({ customType: "late", content: "late" });
					return await next();
				},
				{ capabilities: ["session.message"] },
				0,
			),
		]);
		await runner.emitFunctionHooks({ type: "session_before_switch", reason: "new" });
		expect(emitMessage).toBeDefined();
		expect(() => emitMessage?.()).toThrow("no longer active");
	});

	test("propagates provider-request cancellation and invalidates capabilities", async () => {
		let invocationAborted = false;
		let notify: (() => void) | undefined;
		const runner = makeRunner([
			registration(
				"before_provider_request",
				async (invocation, capabilities) => {
					notify = () => capabilities.ui?.notify("late");
					invocationAborted = invocation.signal.aborted;
					await new Promise<void>(resolve => {
						if (invocation.signal.aborted) {
							resolve();
							return;
						}
						invocation.signal.addEventListener(
							"abort",
							() => {
								invocationAborted = true;
								resolve();
							},
							{ once: true },
						);
					});
				},
				{ capabilities: ["ui.transform", "ui.notify"] },
				0,
			),
		]);
		const controller = new AbortController();
		const pending = runner.emitBeforeProviderRequest({ prompt: "secret" }, undefined, controller.signal);
		controller.abort(new Error("cancelled"));
		await expect(pending).rejects.toThrow("Function hook timed out");
		expect(invocationAborted).toBe(true);
		expect(() => notify?.()).toThrow("no longer active");
	});

	test("marks attempts executed for after-provider-response Function Hooks", async () => {
		const runner = makeRunner([
			registration("after_provider_response", async () => undefined, { capabilities: ["ui"] }, 0),
		]);
		const authority = createAttemptScopeAuthority();
		const store = new AttemptRecordStore(authority);
		const scope = authority.mintMain();
		store.register(scope);
		store.establishClean(scope);
		runner.setAttemptRecordStore(store);

		await runner.emitAfterProviderResponse({ status: 200, headers: {} }, undefined, scope);

		expect(store.isClean(scope)).toBe(false);
	});

	for (const first of ["function", "legacy"]) {
		test(`stops tool_result mediation after the ${first} hook changes owner`, async () => {
			let current = SessionManager.inMemory();
			const changeOwner = async () => {
				await Promise.resolve();
				current = SessionManager.inMemory();
			};
			const extension = makeExtension([]);
			const handlers =
				first === "function"
					? makeExtension([
							registration(
								"tool_result",
								async (_invocation, _capabilities, next) => {
									await changeOwner();
									return await next();
								},
								{ capabilities: ["tool.inspect"] },
								0,
								"read",
							),
						]).handlers.get("tool_result")!
					: [changeOwner];
			let legacyCalls = 0;
			extension.handlers.set("tool_result", [
				...handlers,
				async () => {
					legacyCalls++;
				},
			]);
			const wrapped = new ExtensionToolWrapper(
				{
					name: "read",
					label: "Read",
					description: "Read a file",
					parameters: Type.Object({ path: Type.String() }),
					execute: async () => ({ content: [{ type: "text" as const, text: "done" }] }),
				},
				makeRunnerForManager(extension, () => current),
			);
			await expect(wrapped.execute("call-1", { path: "safe.txt" })).rejects.toThrow("Tool session owner changed");
			expect(legacyCalls).toBe(0);
		});
	}

	for (const failure of [new TypeError("typed failure"), new ToolAbortError("caller cancelled")]) {
		test(`preserves ${failure.message} on owner change before tool_result`, async () => {
			let current = SessionManager.inMemory();
			const controller = new AbortController();
			const extension = makeExtension([]);
			let resultHookCalls = 0;
			extension.handlers.set("tool_result", [
				async () => {
					resultHookCalls++;
				},
			]);
			const wrapped = new ExtensionToolWrapper(
				{
					name: "read",
					label: "Read",
					description: "Read a file",
					parameters: Type.Object({ path: Type.String() }),
					execute: async () => {
						current = SessionManager.inMemory();
						if (!(failure instanceof ToolAbortError)) throw failure;
						controller.abort(failure);
						return { content: [{ type: "text" as const, text: "done" }] };
					},
				},
				makeRunnerForManager(extension, () => current),
			);
			await expect(wrapped.execute("call-1", { path: "safe.txt" }, controller.signal)).rejects.toBe(failure);
			expect(resultHookCalls).toBe(0);
		});
	}

	for (const eventType of ["tool_call", "tool_result"] as const) {
		test(`stops a function-to-function ${eventType} chain after the first hook changes owner`, async () => {
			let current = SessionManager.inMemory();
			let secondHookCalls = 0;
			const extension = makeExtension([
				registration(
					eventType,
					async (_invocation, _capabilities, next) => {
						await Promise.resolve();
						current = SessionManager.inMemory();
						return await next();
					},
					{ capabilities: ["tool.inspect"] },
					0,
					"read",
				),
				registration(
					eventType,
					async () => {
						secondHookCalls += 1;
					},
					{ capabilities: ["tool.inspect"] },
					1,
					"read",
				),
			]);
			const wrapped = new ExtensionToolWrapper(
				{
					name: "read",
					label: "Read",
					description: "Read a file",
					parameters: Type.Object({ path: Type.String() }),
					execute: async () => ({ content: [{ type: "text" as const, text: "done" }] }),
				},
				makeRunnerForManager(extension, () => current),
			);
			await expect(wrapped.execute("call-1", { path: "safe.txt" })).rejects.toThrow("Tool session owner changed");
			expect(secondHookCalls).toBe(0);
		});
	}

	test("blocks session.message from a tool_result hook after the owner changes", async () => {
		let current = SessionManager.inMemory();
		let sendCalls = 0;
		const runtime = new ExtensionRuntime();
		runtime.sendMessage = () => {
			sendCalls += 1;
		};
		const extension = makeExtension([
			registration(
				"tool_result",
				async (_invocation, capabilities) => {
					await Promise.resolve();
					current = SessionManager.inMemory();
					capabilities.session?.emitMessage({ customType: "late", content: "late" });
				},
				{ capabilities: ["session.message"] },
				0,
				"read",
			),
		]);
		const wrapped = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async () => ({ content: [{ type: "text" as const, text: "done" }] }),
			},
			makeRunnerForManager(extension, () => current, runtime),
		);
		await expect(wrapped.execute("call-1", { path: "safe.txt" })).rejects.toThrow("Tool session owner changed");
		expect(sendCalls).toBe(0);
	});

	for (const change of ["adopt", "release"] as const) {
		test(`blocks a delayed tool_call after ${change} rotates the artifact owner token`, async () => {
			const manager = SessionManager.inMemory();
			const borrowed = new ArtifactManager(path.join(os.tmpdir(), "gjc-function-hook-artifact-owner"));
			if (change === "release") manager.adoptArtifactManager(borrowed);
			let executeCalls = 0;
			let secondHookCalls = 0;
			const rotateOwner = () => {
				if (change === "adopt") manager.adoptArtifactManager(borrowed);
				else manager.releaseArtifactManager(borrowed);
			};
			const extension = makeExtension([
				registration(
					"tool_call",
					async (_invocation, _capabilities, next) => {
						await Promise.resolve();
						rotateOwner();
						return await next();
					},
					{ capabilities: ["tool.inspect"] },
					0,
					"read",
				),
				registration(
					"tool_call",
					async () => {
						secondHookCalls += 1;
					},
					{ capabilities: ["tool.inspect"] },
					1,
					"read",
				),
			]);
			const wrapped = new ExtensionToolWrapper(
				{
					name: "read",
					label: "Read",
					description: "Read a file",
					parameters: Type.Object({ path: Type.String() }),
					execute: async () => {
						executeCalls += 1;
						return { content: [{ type: "text" as const, text: "done" }] };
					},
				},
				makeRunnerForManager(extension, () => manager),
			);
			await expect(wrapped.execute("call-1", { path: "safe.txt" })).rejects.toThrow("Tool session owner changed");
			expect(executeCalls).toBe(0);
			expect(secondHookCalls).toBe(0);
		});

		test(`blocks delayed tool_result mediation and late session references after ${change} rotates the artifact owner token`, async () => {
			const manager = SessionManager.inMemory();
			const borrowed = new ArtifactManager(path.join(os.tmpdir(), "gjc-function-hook-artifact-owner-result"));
			if (change === "release") manager.adoptArtifactManager(borrowed);
			let executeCalls = 0;
			let sendCalls = 0;
			const runtime = new ExtensionRuntime();
			runtime.sendMessage = () => {
				sendCalls += 1;
			};
			const extension = makeExtension([
				registration(
					"tool_result",
					async (_invocation, capabilities) => {
						await Promise.resolve();
						if (change === "adopt") manager.adoptArtifactManager(borrowed);
						else manager.releaseArtifactManager(borrowed);
						capabilities.session?.emitMessage({ customType: "late", content: "late" });
					},
					{ capabilities: ["session.message"] },
					0,
					"read",
				),
			]);
			const wrapped = new ExtensionToolWrapper(
				{
					name: "read",
					label: "Read",
					description: "Read a file",
					parameters: Type.Object({ path: Type.String() }),
					execute: async () => {
						executeCalls += 1;
						return { content: [{ type: "text" as const, text: "done" }] };
					},
				},
				makeRunnerForManager(extension, () => manager, runtime),
			);
			await expect(wrapped.execute("call-1", { path: "safe.txt" })).rejects.toThrow("Tool session owner changed");
			expect(executeCalls).toBe(1);
			expect(sendCalls).toBe(0);
		});
	}

	test("catches an in-memory delayed tool_call after moveTo changes cwd generation", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-function-hook-move-owner-"));
		const cwdA = path.join(root, "a");
		const cwdB = path.join(root, "b");
		await fs.mkdir(cwdA);
		await fs.mkdir(cwdB);
		try {
			const manager = SessionManager.inMemory(cwdA);
			const token = manager.getArtifactOwnerToken();
			const generation = manager.getCwdGeneration();
			let executeCalls = 0;
			const extension = makeExtension([
				registration(
					"tool_call",
					async () => {
						await Promise.resolve();
						await manager.moveTo(cwdB);
					},
					{ capabilities: ["tool.inspect"] },
					0,
					"read",
				),
			]);
			const wrapped = new ExtensionToolWrapper(
				{
					name: "read",
					label: "Read",
					description: "Read a file",
					parameters: Type.Object({ path: Type.String() }),
					execute: async () => {
						executeCalls += 1;
						return { content: [{ type: "text" as const, text: "done" }] };
					},
				},
				makeRunnerForManager(extension, () => manager),
			);
			await expect(wrapped.execute("call-1", { path: "safe.txt" })).rejects.toThrow("Tool session owner changed");
			expect(executeCalls).toBe(0);
			expect(manager.getArtifactOwnerToken()).toBe(token);
			expect(manager.getCwdGeneration()).toBe(generation + 1);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("allows a same-session moveTo during verified tool_result mediation", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-function-hook-result-move-"));
		const cwdA = path.join(root, "a");
		const cwdB = path.join(root, "b");
		await fs.mkdir(cwdA);
		await fs.mkdir(cwdB);
		try {
			const manager = SessionManager.inMemory(cwdA);
			const token = manager.getArtifactOwnerToken();
			const generation = manager.getCwdGeneration();
			const extension = makeExtension([
				registration(
					"tool_result",
					async () => {
						await Promise.resolve();
						await manager.moveTo(cwdB);
					},
					{ capabilities: ["tool.inspect"] },
					0,
					"read",
				),
			]);
			const wrapped = new ExtensionToolWrapper(
				{
					name: "read",
					label: "Read",
					description: "Read a file",
					parameters: Type.Object({ path: Type.String() }),
					execute: async () => ({ content: [{ type: "text" as const, text: "done" }] }),
				},
				makeRunnerForManager(extension, () => manager),
			);
			const result = await wrapped.execute("call-1", { path: "safe.txt" });
			expect(result.content).toEqual([{ type: "text", text: "done" }]);
			expect(manager.getArtifactOwnerToken()).toBe(token);
			expect(manager.getCwdGeneration()).toBe(generation + 1);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("fences owner guards and deferred capabilities during a staged transcript adoption", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-hook-staged-adoption-"));
		const destination = SessionManager.explicitDestination(cwd);
		const predecessor = SessionManager.create(cwd, destination);
		const hookStarted = Promise.withResolvers<void>();
		const hookGate = Promise.withResolvers<void>();
		const staged = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let target: SessionManager | undefined;
		let switching: Promise<void> | undefined;
		let emitting: Promise<unknown> = Promise.resolve();
		let sendCalls = 0;
		try {
			predecessor.setSessionMemoryMode("enabled");
			predecessor.appendMessage({ role: "user", content: "predecessor transcript", timestamp: 1 });
			await predecessor.ensureOnDisk();
			const predecessorFile = predecessor.getSessionFile();
			if (!predecessorFile) throw new Error("Expected predecessor transcript");
			const predecessorId = predecessor.getSessionId();
			const generation = predecessor.getSessionIdentityGeneration();

			target = SessionManager.create(cwd, destination);
			target.appendMessage({ role: "user", content: "prefix", timestamp: 1 });
			const kept = target.appendMessage({ role: "user", content: "staged target", timestamp: 2 });
			target.appendCompaction("summary", undefined, kept, 1);
			await target.ensureOnDisk();
			await target.flush();
			const targetSessionId = target.getSessionId();
			const targetFile = target.getSessionFile();
			if (!targetFile) throw new Error("Missing staged transcript");
			await target.close();
			target = undefined;
			expect(targetFile).not.toBe(predecessorFile);

			const runtime = new ExtensionRuntime();
			runtime.sendMessage = () => {
				sendCalls += 1;
			};
			const extension = makeExtension([
				registration(
					"tool_result",
					async (_invocation, capabilities) => {
						hookStarted.resolve();
						await hookGate.promise;
						capabilities.session?.emitMessage({ customType: "late", content: "late" });
					},
					{ capabilities: ["session.message"] },
					0,
					"read",
				),
			]);
			const runner = makeRunnerForManager(extension, () => predecessor, runtime);
			const strictGuard = runner.captureSessionOwnerGuard();
			const relocationGuard = runner.captureSessionOwnerGuard({ allowRelocation: true });
			emitting = runner.emitToolResult(
				{
					type: "tool_result",
					toolName: "read",
					toolCallId: "call-1",
					input: {},
					content: [],
					details: undefined,
					isError: false,
				},
				undefined,
				{ assertOwner: relocationGuard },
			);
			await hookStarted.promise;

			SessionManagerTestHooks.eagerHydrationMaxBytesOverride = 1;
			SessionManagerTestHooks.beforeStagedTranscriptAdoptionCommit = async filePath => {
				if (filePath !== targetFile) return;
				staged.resolve();
				await release.promise;
			};
			switching = predecessor.setSessionFile(targetFile);
			// Sidecar fallback can catch callback errors. Assert outside the loader.
			await Promise.race([staged.promise, switching]);
			expect(predecessor.hasStagedTranscriptAdoption()).toBe(true);
			expect(predecessor.getSessionFile()).toBe(targetFile);
			expect(predecessor.getSessionId()).toBe(predecessorId);
			expect(predecessor.getSessionIdentityGeneration()).toBe(generation);
			hookGate.resolve();
			await expect(emitting).rejects.toThrow("Tool session owner changed");
			expect(sendCalls).toBe(0);
			expect(() => strictGuard()).toThrow("Tool session owner changed");
			expect(() => relocationGuard()).toThrow("Tool session owner changed");
			expect(() => runner.captureSessionOwnerGuard()).toThrow("Tool session owner changed");
			expect(() => runner.captureSessionOwnerGuard({ allowRelocation: true })).toThrow("Tool session owner changed");
			release.resolve();
			await switching;

			expect(predecessor.hasStagedTranscriptAdoption()).toBe(false);
			expect(predecessor.getSessionId()).toBe(targetSessionId);
			expect(predecessor.getSessionIdentityGeneration()).toBe(generation + 1);
		} finally {
			hookGate.resolve();
			release.resolve();
			await emitting.catch(() => {});
			await switching?.catch(() => {});
			SessionManagerTestHooks.beforeStagedTranscriptAdoptionCommit = undefined;
			SessionManagerTestHooks.eagerHydrationMaxBytesOverride = undefined;
			await target?.close().catch(() => {});
			await predecessor.close().catch(() => {});
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	test("uses the confirmed session cwd for extension contexts after moveTo", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-function-hook-context-cwd-")));
		const cwdA = path.join(root, "a");
		const cwdB = path.join(root, "b");
		await fs.mkdir(cwdA);
		await fs.mkdir(cwdB);
		try {
			const manager = SessionManager.inMemory(cwdA);
			const runner = new ExtensionRunner(
				[makeExtension([])],
				new ExtensionRuntime(),
				cwdA,
				() => manager,
				{} as never,
			);
			expect(runner.createContext().cwd).toBe(cwdA);
			await manager.moveTo(cwdB);
			expect(runner.createContext().cwd).toBe(cwdB);
			expect(runner.createContext().sessionManager.getCwd()).toBe(cwdB);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("keeps function-hook filesystem roots anchored to the initial cwd after moveTo", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-function-hook-root-anchor-")));
		const cwdA = path.join(root, "a");
		const cwdB = path.join(root, "b");
		await fs.mkdir(cwdA);
		await fs.mkdir(cwdB);
		await Bun.write(path.join(cwdA, "document.txt"), "initial");
		await Bun.write(path.join(cwdB, "document.txt"), "moved");
		await Bun.write(path.join(cwdB, "moved-only.txt"), "moved-only");
		try {
			const manager = SessionManager.inMemory(cwdA);
			const outcomes: Array<Record<string, string>> = [];
			const extension = makeExtension([
				registration(
					"tool_call",
					async (_invocation, capabilities) => {
						const outcome: Record<string, string> = {};
						const read = async (key: string, filePath: string) => {
							try {
								outcome[key] = (await capabilities.filesystem?.readFile(filePath)) ?? "missing";
							} catch (error) {
								outcome[key] = error instanceof Error ? error.message : String(error);
							}
						};
						await read("relative", "document.txt");
						await read("movedOnly", "moved-only.txt");
						await read("absoluteInitial", path.join(cwdA, "document.txt"));
						outcomes.push(outcome);
						return undefined;
					},
					{ capabilities: ["filesystem.read"], filesystemRoots: ["."] },
					0,
					"read",
				),
			]);
			const runner = new ExtensionRunner([extension], new ExtensionRuntime(), cwdA, () => manager, {} as never);
			await runner.emitToolCall(toolCall());
			expect(outcomes[0]?.relative).toBe("initial");
			expect(outcomes[0]?.absoluteInitial).toBe("initial");

			await manager.moveTo(cwdB);
			await runner.emitToolCall(toolCall());
			expect(outcomes[1]?.relative).toContain("outside its declared grant");
			expect(outcomes[1]?.movedOnly).toContain("outside its declared grant");
			expect(outcomes[1]?.absoluteInitial).toBe("initial");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("resolves function-hook relative file paths against the call-time cwd after moveTo", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-function-hook-relative-cwd-")));
		const cwdA = path.join(root, "a");
		const cwdB = path.join(root, "b");
		await fs.mkdir(cwdA);
		await fs.mkdir(cwdB);
		await Bun.write(path.join(cwdB, "moved-only.txt"), "moved-only");
		try {
			const manager = SessionManager.inMemory(cwdA);
			await manager.moveTo(cwdB);
			let content: string | undefined;
			const extension = makeExtension([
				registration(
					"tool_call",
					async (_invocation, capabilities) => {
						content = await capabilities.filesystem?.readFile("moved-only.txt");
						return undefined;
					},
					{ capabilities: ["filesystem.read"], filesystemRoots: [cwdB] },
					0,
					"read",
				),
			]);
			const runner = new ExtensionRunner([extension], new ExtensionRuntime(), cwdA, () => manager, {} as never);
			await runner.emitToolCall(toolCall());
			expect(content).toBe("moved-only");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
