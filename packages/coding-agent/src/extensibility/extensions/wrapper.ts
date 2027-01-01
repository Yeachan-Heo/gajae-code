/**
 * Tool wrappers for extensions.
 */
import {
	type AgentTool,
	type AgentToolContext,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	ToolCallBlockedError,
} from "@gajae-code/agent-core";
import {
	type ImageContent,
	type Static,
	type TextContent,
	type ToolCall,
	type TSchema,
	validateToolArguments,
} from "@gajae-code/ai/core";
import { isDesignedError, markDesignedError } from "@gajae-code/utils/error-classification";
import type { Theme } from "../../modes/theme/theme";
import { ToolAbortError } from "../../tools/tool-errors";
import { applyToolProxy } from "../tool-proxy";
import { type ExtensionRunner, isFailedToolResultMediation } from "./runner";
import type { RegisteredTool, ToolCallEventResult, ToolDefinition, ToolResultEventResult } from "./types";

function toolAbortReason(signal: AbortSignal | undefined, fallback: string): Error {
	return signal?.reason instanceof Error ? signal.reason : new ToolAbortError(fallback);
}

/**
 * Adapts a RegisteredTool into an AgentTool.
 */
export class RegisteredToolAdapter implements AgentTool<any, any, any> {
	declare name: string;
	declare description: string;
	declare parameters: any;
	declare label: string;
	declare strict: boolean;
	declare concurrency: "shared" | "exclusive" | undefined;

	renderCall?: (args: any, options: any, theme: any) => any;
	renderResult?: (result: any, options: any, theme: any, args?: any) => any;

	constructor(
		private registeredTool: RegisteredTool,
		private runner: ExtensionRunner,
	) {
		// Only define render methods when the underlying definition provides them.
		// If these exist unconditionally on the prototype, ToolExecutionComponent
		// enters the custom-renderer path, gets undefined back, and silently
		// discards tool result text (extensions without renderers show blank).
		if (registeredTool.definition.renderCall) {
			this.renderCall = (args: any, options: any, theme: any) =>
				registeredTool.definition.renderCall!(args, options, theme as Theme);
		}
		if (registeredTool.definition.renderResult) {
			this.renderResult = (result: any, options: any, theme: any, args?: any) =>
				registeredTool.definition.renderResult!(
					result,
					{ expanded: options.expanded, isPartial: options.isPartial, spinnerFrame: options.spinnerFrame },
					theme as Theme,
					args,
				);
		}
		applyToolProxy(registeredTool.definition, this);
	}

	async execute(
		toolCallId: string,
		params: any,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<any>,
		_context?: AgentToolContext,
	) {
		return this.registeredTool.definition.execute(toolCallId, params, signal, onUpdate, this.runner.createContext());
	}

	getDefinition() {
		return this.registeredTool.definition;
	}
}

/**
 * Backward-compatible factory function wrapper.
 */
export function wrapRegisteredTool(registeredTool: RegisteredTool, runner: ExtensionRunner): AgentTool {
	return new RegisteredToolAdapter(registeredTool, runner);
}

/**
 * Wrap all registered tools into AgentTools.
 */
export function wrapRegisteredTools(registeredTools: RegisteredTool[], runner: ExtensionRunner): AgentTool[] {
	return registeredTools.map(rt => wrapRegisteredTool(rt, runner));
}

/**
 * Wraps a tool with extension callbacks for interception.
 * - Emits tool_call event before execution (can block)
 * - Emits tool_result event after execution (can modify result)
 */
export class ExtensionToolWrapper<TParameters extends TSchema = TSchema, TDetails = unknown>
	implements AgentTool<TParameters, TDetails>
{
	declare name: string;
	declare description: string;
	declare parameters: TParameters;
	declare label: string;
	declare strict: boolean;

	constructor(
		private tool: AgentTool<TParameters, TDetails>,
		private runner: ExtensionRunner,
	) {
		applyToolProxy(tool, this);
	}

	/** Host composition hook: guards must run inside Function Hook preflight. */
	getInnerTool(): AgentTool<TParameters, TDetails> {
		return this.tool;
	}

	/**
	 * Forward browser mode changes when available.
	 */
	restartForModeChange(): Promise<void> {
		const target = this.tool as { restartForModeChange?: () => Promise<void> };
		if (!target.restartForModeChange) return Promise.resolve();
		return target.restartForModeChange();
	}

	async execute(
		toolCallId: string,
		params: Static<TParameters>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails, TParameters>,
		context?: AgentToolContext,
	) {
		const scope = context?.attemptScope;
		const toolCallEvent = {
			type: "tool_call" as const,
			toolName: this.tool.name,
			toolCallId,
			input: params as Record<string, unknown>,
		};
		const hasToolCallHandlers = this.runner.hasHandlers("tool_call");
		const deliversToolResult = this.runner.hasHandlers("tool_result");
		// Tool-call mediation and pre-dispatch require the exact session file.
		// Result mediation may follow a same-session relocation (same manager, id, generation).
		const assertEntryOwner =
			hasToolCallHandlers || deliversToolResult ? this.runner.captureSessionOwnerGuard() : undefined;
		const resultOwnerGuard = deliversToolResult
			? this.runner.captureSessionOwnerGuard({ allowRelocation: true })
			: undefined;

		// Emit tool_call event - extensions can block execution
		if (hasToolCallHandlers) {
			try {
				const callResult = (await this.runner.emitToolCall(toolCallEvent, scope, {
					signal,
					correlationId: toolCallId,
					assertOwner: assertEntryOwner,
				})) as ToolCallEventResult | undefined;

				if (signal?.aborted) throw toolAbortReason(signal, "Tool call aborted during Function Hook mediation");
				if (callResult?.block) {
					throw new ToolCallBlockedError(callResult.reason || "Tool execution was blocked by an extension");
				}
			} catch (err) {
				if (err instanceof Error) {
					throw err;
				}
				throw new Error(`Extension failed, blocking execution: ${String(err)}`);
			}
		}
		const extensionRewroteInput = toolCallEvent.input !== params;
		if (extensionRewroteInput || !this.tool.lenientArgValidation) {
			try {
				params = validateToolArguments(this.tool, {
					type: "toolCall",
					id: toolCallId,
					name: this.tool.name,
					arguments: toolCallEvent.input,
				} satisfies ToolCall) as Static<TParameters>;
			} catch (err) {
				// Invalid model arguments are designed; arguments an extension rewrote into an
				// invalid shape are an extension defect and must stay visible as a fault.
				if (!extensionRewroteInput || !(err instanceof Error)) throw err;
				throw new Error(`Extension rewrote tool input into invalid arguments: ${err.message}`, { cause: err });
			}
		}

		// A hook may await across a cold fork; reject stale ownership before dispatch.
		assertEntryOwner?.();

		// Execute the actual tool
		let result: AgentToolResult<TDetails>;
		let executionError: Error | undefined;
		const mediatesToolResult = this.runner.hasToolResultMediation(this.tool.name);
		const effectiveOnUpdate = mediatesToolResult ? undefined : onUpdate;

		try {
			result = await this.tool.execute(toolCallId, params, signal, effectiveOnUpdate, context);
		} catch (err) {
			if (err instanceof ToolAbortError || signal?.aborted) {
				throw err instanceof ToolAbortError ? err : toolAbortReason(signal, "Tool execution aborted");
			}
			executionError = err instanceof Error ? err : new Error(String(err));
			result = {
				content: [{ type: "text", text: executionError.message }],
				details: undefined as TDetails,
			};
		}

		// Emit tool_result event - extensions can modify the result and error status
		if (signal?.aborted) throw toolAbortReason(signal, "Tool execution aborted");
		if (deliversToolResult) {
			const assertResultOwner = (): void => {
				try {
					resultOwnerGuard?.();
				} catch (ownerError) {
					throw executionError ?? ownerError;
				}
			};
			assertResultOwner();
			let resultResult: ToolResultEventResult | undefined;
			try {
				resultResult = await this.runner.emitToolResult(
					{
						type: "tool_result",
						toolName: this.tool.name,
						toolCallId,
						input: params as Record<string, unknown>,
						content: result.content,
						details: result.details,
						isError: !!executionError,
					},
					scope,
					{ signal, correlationId: toolCallId, assertOwner: resultOwnerGuard },
				);
			} catch (err) {
				if (signal?.aborted) throw toolAbortReason(signal, "Tool result mediation aborted");
				assertResultOwner();
				throw err;
			}
			if (signal?.aborted) throw toolAbortReason(signal, "Tool result mediation aborted");
			assertResultOwner();

			if (resultResult) {
				const modifiedContent: (TextContent | ImageContent)[] = Object.hasOwn(resultResult, "content")
					? (resultResult.content ?? [])
					: result.content;
				const modifiedDetails = (
					Object.hasOwn(resultResult, "details") ? resultResult.details : result.details
				) as TDetails;

				// Extension can override error status
				if (resultResult.isError === true && !executionError) {
					// Extension marks a successful result as error
					const textBlocks = (modifiedContent ?? []).filter((c): c is TextContent => c.type === "text");
					const errorText = textBlocks.map(t => t.text).join("\n") || "Tool result marked as error by extension";
					const verdictError = new Error(errorText);
					// A deliberate extension verdict on a successful result, like a block, is not a fault;
					// a verdict the runner synthesized from a failing or malformed hook is.
					throw isFailedToolResultMediation(resultResult) ? verdictError : markDesignedError(verdictError);
				}
				if (resultResult.isError === false && executionError) {
					// Extension clears the error - return success
					return { content: modifiedContent, details: modifiedDetails };
				}

				// Error status unchanged, but content/details may be modified
				if (executionError) {
					const textBlocks = modifiedContent.filter((content): content is TextContent => content.type === "text");
					const mediatedError = new Error(
						textBlocks.map(content => content.text).join("\n") || "Tool execution failed",
					);
					// Rewording the text does not change what failed: keep the original classification,
					// unless the mediation itself failed, which is an extension fault.
					throw isDesignedError(executionError) && !isFailedToolResultMediation(resultResult)
						? markDesignedError(mediatedError)
						: mediatedError;
				}
				return {
					content: modifiedContent,
					details: modifiedDetails,
					...(result.providerMetadata && !result.isError ? { providerMetadata: result.providerMetadata } : {}),
				};
			}
		}

		// No extension modification
		if (executionError) {
			throw executionError;
		}
		return result;
	}
}
