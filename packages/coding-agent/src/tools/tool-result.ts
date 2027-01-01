import type { AgentToolResult } from "@gajae-code/agent-core";
import type { ImageContent, TextContent } from "@gajae-code/ai/core";
import type { OutputSummary, ReadWindow, TruncationResult } from "../session/streaming-output";
import type { SpotlightDecisionMeta, SpotlightShapingMeta } from "../spotlight/types";
import type {
	OutputMeta,
	TruncationMeta,
	TruncationOptions,
	TruncationSummaryOptions,
	TruncationTextOptions,
} from "./output-meta";
import { outputMeta } from "./output-meta";

type ToolContent = Array<TextContent | ImageContent>;

type DetailsWithMeta = { meta?: OutputMeta };

export class ToolResultBuilder<TDetails extends DetailsWithMeta> {
	#details: TDetails;
	#meta = outputMeta();
	#content: ToolContent = [];

	constructor(details?: TDetails) {
		this.#details = details ?? ({} as TDetails);
	}

	text(text: string): this {
		this.#content = [{ type: "text", text }];
		return this;
	}

	content(content: ToolContent): this {
		this.#content = content;
		return this;
	}

	truncation(result: TruncationResult, options: TruncationOptions): this {
		this.#meta.truncation(result, options);
		return this;
	}

	truncationWindows(
		windows: ReadWindow,
		options?: {
			artifactId?: string;
			noticeOwner?: "body";
			maxBytes?: number;
			rangeBase?: "file" | "window";
		},
	): this {
		this.#meta.truncationWindows(windows, options);
		return this;
	}

	truncationFromSummary(summary: OutputSummary, options: TruncationSummaryOptions): this {
		this.#meta.truncationFromSummary(summary, options);
		return this;
	}

	truncationFromText(text: string, options: TruncationTextOptions): this {
		this.#meta.truncationFromText(text, options);
		return this;
	}

	limits(limits: { matchLimit?: number; resultLimit?: number; headLimit?: number; columnMax?: number }): this {
		this.#meta.limits(limits);
		return this;
	}

	sourceUrl(value: string): this {
		this.#meta.sourceUrl(value);
		return this;
	}

	sourcePath(value: string): this {
		this.#meta.sourcePath(value);
		return this;
	}

	sourceInternal(value: string): this {
		this.#meta.sourceInternal(value);
		return this;
	}

	diagnostics(summary: string, messages: string[]): this {
		this.#meta.diagnostics(summary, messages);
		return this;
	}

	retention(policy: "bash", bytes?: number): this {
		this.#meta.retention(policy, bytes);
		return this;
	}

	shaping(meta: SpotlightShapingMeta): this {
		this.#meta.shaping(meta);
		return this;
	}

	spotlightDecision(meta: SpotlightDecisionMeta): this {
		this.#meta.spotlightDecision(meta);
		return this;
	}

	truncationMeta(meta: TruncationMeta): this {
		this.#meta.truncationMeta(meta);
		return this;
	}

	done(): AgentToolResult<TDetails> {
		const meta = this.#meta.get();
		if (meta) {
			this.#details.meta = meta;
		}
		const hasDetails = Object.entries(this.#details).some(([, value]) => value !== undefined);

		return {
			content: this.#content,
			details: hasDetails ? this.#details : undefined,
		};
	}
}

export function toolResult<TDetails extends DetailsWithMeta>(details?: TDetails): ToolResultBuilder<TDetails> {
	return new ToolResultBuilder(details);
}
