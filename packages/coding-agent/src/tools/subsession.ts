import { createHash } from "node:crypto";
import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@gajae-code/agent-core";
import { prompt } from "@gajae-code/utils";
import * as z from "zod/v4";
import { formatAttachCommand } from "../modes/attach-command";
import subsessionDescription from "../prompts/tools/subsession.md" with { type: "text" };
import { SdkClientError } from "../sdk/client/client";
import { SubsessionError, type SubsessionService } from "../sdk/subsession-service";
import { wrapUntrustedContent } from "../session/messages";

const referenceSchema = z
	.string()
	.min(1)
	.max(256)
	.refine(value => value.trim().length > 0);
const subsessionSchema = z.strictObject({
	action: z.enum(["spawn", "reconcile", "prompt", "steer", "read", "wait", "cancel", "list"]),
	handle: referenceSchema.optional().describe("Opaque child handle issued to this parent"),
	reference: referenceSchema.optional().describe("Opaque spawn reference returned with an uncertain spawn result"),
	prompt: z
		.string()
		.min(1)
		.max(1_000_000)
		.refine(value => value.trim().length > 0)
		.optional(),
	label: referenceSchema.optional(),
	worktree: z
		.union([z.boolean(), z.strictObject({ name: referenceSchema.optional() })])
		.optional()
		.describe("Explicit worktree launch choice for spawn; optional name selects a named branch worktree"),
	turn: z
		.strictObject({
			clientRef: referenceSchema,
			commandId: referenceSchema,
			turnId: referenceSchema,
		})
		.optional()
		.describe("Exact issued turn reference; never a session ID"),
	timeoutMs: z.number().int().min(1).max(300_000).optional(),
	scope: z.enum(["turn", "session"]).optional().describe("Required cancellation scope"),
	offset: z.number().int().min(0).max(256).optional(),
	cursor: z
		.string()
		.min(1)
		.max(4096)
		.refine(value => value.trim().length > 0)
		.optional(),
	limit: z.number().int().min(1).max(100).optional(),
});

type SubsessionParams = z.infer<typeof subsessionSchema>;
type Receipt = Record<string, unknown>;

const allowedFields: Record<SubsessionParams["action"], readonly (keyof SubsessionParams)[]> = {
	spawn: ["prompt", "label", "worktree"],
	reconcile: ["reference"],
	prompt: ["handle", "prompt"],
	steer: ["handle", "turn", "prompt"],
	read: ["handle", "turn", "cursor", "limit"],
	wait: ["handle", "turn", "timeoutMs"],
	cancel: ["handle", "scope", "turn"],
	list: ["offset", "limit"],
};

const errorMessages = {
	invalid_input: "Invalid subsession arguments. Supply only the fields documented for this action.",
	not_owned: "This parent does not own the requested child or turn.",
	idempotency_conflict: "This tool call already identifies a different request.",
	capacity: "Subsession capacity has been reached.",
	closed: "The parent or child is closed for this operation.",
	unavailable: "The subsession service or operation is unavailable; completion is not confirmed.",
	aborted: "The subsession operation was aborted.",
	prompt_rejected: "The child rejected the prompt before it was accepted; it never ran and can be submitted again.",
	uncertain:
		"The subsession operation outcome is uncertain. Reconcile with the spawn reference returned in this result before starting another spawn.",
} as const;

/** Reconstruct local errors without trusting backend or persisted receipt messages. */
export function safeSubsessionError(code: unknown): { code: keyof typeof errorMessages; message: string } {
	const safeCode =
		typeof code === "string" && Object.hasOwn(errorMessages, code)
			? (code as keyof typeof errorMessages)
			: "unavailable";
	return { code: safeCode, message: errorMessages[safeCode] };
}

function required<T>(value: T | undefined): T {
	if (value === undefined) throw new SubsessionError("invalid_input", errorMessages.invalid_input);
	return value;
}

function requestKey(toolCallId: string): string {
	if (typeof toolCallId !== "string" || toolCallId.trim().length === 0)
		throw new SubsessionError("invalid_input", errorMessages.invalid_input);
	// Only the runtime-issued call ID participates: retries cannot choose new authority or identity.
	return createHash("sha256").update(toolCallId).digest("hex");
}

function attachCommandForReceipt(sessionId: string, agentDir: string | undefined): { attachCommand?: string } {
	try {
		const resolved = agentDir?.trim() ? path.resolve(agentDir) : undefined;
		return { attachCommand: formatAttachCommand(sessionId, resolved) };
	} catch {
		// A formatting failure must not replace an admitted child receipt or hide its identity.
		return {};
	}
}

function receipt(details: Receipt, isError = false): AgentToolResult<Receipt> {
	// Transcript entries and turn content share the text field. Frame only the
	// model view, leaving exact references, status and SDK details intact.
	const text = JSON.stringify(details, (key, value: unknown) => {
		if (key === "text" && typeof value === "string") return wrapUntrustedContent(value);
		// Only top-level tool errors are fixed local messages.
		if (!isError && (key === "error" || key === "outcome") && value !== undefined)
			return wrapUntrustedContent(JSON.stringify(value));
		return value;
	});
	return {
		content: [{ type: "text", text }],
		details,
		...(isError ? { isError: true } : {}),
	};
}

export class SubsessionTool implements AgentTool<typeof subsessionSchema, Receipt> {
	readonly name = "subsession";
	readonly label = "Subsession";
	readonly summary = "Manage this parent's hosted child sessions and exact turns";
	readonly description = prompt.render(subsessionDescription);
	readonly parameters = subsessionSchema;
	readonly strict = true;
	readonly intent = "omit";
	readonly loadMode = "discoverable";
	readonly #getService: () => Omit<SubsessionService, "dispose"> | undefined;

	constructor(getService: () => Omit<SubsessionService, "dispose"> | undefined) {
		this.#getService = getService;
	}

	async execute(
		toolCallId: string,
		params: SubsessionParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<Receipt>> {
		let uncertainReference: string | undefined;
		try {
			const parsed = subsessionSchema.safeParse(params);
			if (!parsed.success) throw new SubsessionError("invalid_input", errorMessages.invalid_input);
			const input = parsed.data;
			const fields = allowedFields[input.action];
			if (Object.keys(input).some(key => key !== "action" && !fields.includes(key as keyof SubsessionParams)))
				throw new SubsessionError("invalid_input", errorMessages.invalid_input);
			if (
				(input.action === "read" && input.turn !== undefined && ("cursor" in input || "limit" in input)) ||
				(input.action === "cancel" && input.scope === "session" && "turn" in input)
			)
				throw new SubsessionError("invalid_input", errorMessages.invalid_input);
			const service = this.#getService();
			if (!service) throw new SubsessionError("unavailable", errorMessages.unavailable);
			switch (input.action) {
				case "spawn": {
					if (signal?.aborted) throw new SubsessionError("aborted", errorMessages.aborted);
					const spawnKey = requestKey(toolCallId);
					uncertainReference = spawnKey;
					const spawned = await service.spawn(
						{
							requestKey: spawnKey,
							prompt: required(input.prompt),
							...(input.label === undefined ? {} : { label: input.label }),
							...(input.worktree === undefined ? {} : { worktree: input.worktree }),
							spawningToolCallId: toolCallId,
						},
						signal,
					);
					if (signal?.aborted) {
						try {
							await service.cancel(spawned.handle, { scope: "turn", turn: spawned.initialTurn });
						} catch {
							// Still attempt exact child closure when seed cancellation is not confirmed.
						}
						try {
							await service.cancel(spawned.handle, { scope: "session" });
						} catch {
							// The aborted result stays terminal even if close cannot be confirmed.
						}
						throw new SubsessionError("aborted", errorMessages.aborted);
					}
					return receipt({
						action: input.action,
						...spawned,
						...attachCommandForReceipt(spawned.sessionId, service.agentDir),
					});
				}
				case "reconcile": {
					const reconciled = await service.reconcile(required(input.reference), signal);
					return receipt({
						action: input.action,
						...reconciled,
						...attachCommandForReceipt(reconciled.sessionId, service.agentDir),
					});
				}
				case "prompt":
					return receipt({
						action: input.action,
						handle: required(input.handle),
						turn: await service.prompt(required(input.handle), required(input.prompt), requestKey(toolCallId)),
					});
				case "steer":
					return receipt({
						action: input.action,
						handle: required(input.handle),
						turn: required(input.turn),
						status: await service.steer(
							required(input.handle),
							required(input.turn),
							required(input.prompt),
							requestKey(toolCallId),
						),
					});
				case "read":
					return input.turn === undefined
						? receipt({
								action: input.action,
								handle: required(input.handle),
								...(await service.read(required(input.handle), {
									...(input.cursor === undefined ? {} : { cursor: input.cursor }),
									...(input.limit === undefined ? {} : { limit: input.limit }),
								})),
							})
						: receipt({
								action: input.action,
								handle: required(input.handle),
								result: await service.result(required(input.handle), input.turn),
							});
				case "wait":
					return receipt({
						action: input.action,
						handle: required(input.handle),
						turn: required(input.turn),
						...(await service.wait(required(input.handle), required(input.turn), input.timeoutMs, signal)),
					});
				case "cancel": {
					const scope = required(input.scope);
					const selection = scope === "turn" ? { scope, turn: required(input.turn) } : { scope };
					return receipt({
						action: input.action,
						handle: required(input.handle),
						scope,
						status: await service.cancel(required(input.handle), selection),
					});
				}
				case "list":
					return receipt({
						action: input.action,
						...service.list({
							...(input.offset === undefined ? {} : { offset: input.offset }),
							...(input.limit === undefined ? {} : { limit: input.limit }),
						}),
					});
			}
		} catch (error) {
			// Backend messages, causes, stacks, and validation inputs can contain credentials.
			const code = error instanceof SubsessionError || error instanceof SdkClientError ? error.code : undefined;
			const safe = safeSubsessionError(code);
			return receipt(
				{
					error:
						safe.code === "uncertain" && uncertainReference !== undefined
							? { ...safe, reference: uncertainReference }
							: safe,
				},
				true,
			);
		}
	}
}
