import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@gajae-code/agent-core";
import { type MermaidRenderOptions, prompt, renderMermaidAscii } from "@gajae-code/utils";
import * as z from "zod/v4";
import renderMermaidDescription from "../prompts/tools/render-mermaid.md" with { type: "text" };
import { artifactSaveFailureText, awaitBoundedArtifactOperation } from "../session/streaming-output";
import { captureToolArtifactOwner } from "./artifact-owner";
import { publishExplicitArtifactText } from "./fetch";
import type { ToolSession } from "./index";
import type { OutputMeta } from "./output-meta";

const renderMermaidSchema = z.object({
	mermaid: z.string().describe("mermaid source"),
	config: z
		.object({
			useAscii: z.boolean().optional(),
			paddingX: z.number().optional(),
			paddingY: z.number().optional(),
			boxBorderPadding: z.number().optional(),
		})
		.optional(),
});

type RenderMermaidParams = z.infer<typeof renderMermaidSchema>;

function sanitizeRenderConfig(config: MermaidRenderOptions | undefined): MermaidRenderOptions | undefined {
	if (!config) return undefined;
	return {
		useAscii: config.useAscii,
		boxBorderPadding:
			config.boxBorderPadding === undefined ? undefined : Math.max(0, Math.floor(config.boxBorderPadding)),
		paddingX: config.paddingX === undefined ? undefined : Math.max(0, Math.floor(config.paddingX)),
		paddingY: config.paddingY === undefined ? undefined : Math.max(0, Math.floor(config.paddingY)),
	};
}
export interface RenderMermaidToolDetails {
	artifactId?: string;
	meta?: OutputMeta;
}

interface SavedMermaidArtifact {
	artifactId?: string;
	failure?: string;
}

async function saveMermaidArtifact(
	session: ToolSession,
	ascii: string,
	assertOwner: () => void,
): Promise<SavedMermaidArtifact> {
	const allocateOutputArtifact = session.allocateOutputArtifact;
	if (!allocateOutputArtifact) return {};
	try {
		const outcome = await awaitBoundedArtifactOperation(async () => {
			assertOwner();
			const { path: artifactPath, id } = (await allocateOutputArtifact("render_mermaid")) ?? {};
			assertOwner();
			if (!artifactPath || !id) return undefined;
			await publishExplicitArtifactText(artifactPath, ascii, assertOwner);
			assertOwner();
			return id;
		}, "publication");
		const failure = artifactSaveFailureText(outcome);
		if (failure) return { failure };
		if (outcome.status !== "settled" || !outcome.value) return {};
		return { artifactId: outcome.value };
	} catch {
		return { failure: "no artifact reference is available" };
	}
}

export class RenderMermaidTool implements AgentTool<typeof renderMermaidSchema, RenderMermaidToolDetails> {
	readonly name = "render_mermaid";
	readonly label = "RenderMermaid";
	readonly summary = "Render a Mermaid diagram to an image";
	readonly description: string;
	readonly parameters = renderMermaidSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";

	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(renderMermaidDescription);
	}

	async execute(
		_toolCallId: string,
		params: RenderMermaidParams,
		_signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<RenderMermaidToolDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<RenderMermaidToolDetails>> {
		const ascii = renderMermaidAscii(params.mermaid, sanitizeRenderConfig(params.config));
		const assertOwner = captureToolArtifactOwner(this.session);
		const saved = await saveMermaidArtifact(this.session, ascii, assertOwner);
		assertOwner();
		const artifactLine = saved.artifactId ? `\n\nSaved artifact: artifact://${saved.artifactId}` : "";
		const failureNotice = saved.failure ? `Artifact storage failed: ${saved.failure}` : undefined;
		const text = `${ascii}${artifactLine}${failureNotice ? `\n\n${failureNotice}` : ""}`;
		const details: RenderMermaidToolDetails = { artifactId: saved.artifactId };
		if (failureNotice && saved.failure) {
			const totalBytes = Buffer.byteLength(text, "utf-8");
			const totalLines = text.split("\n").length;
			details.meta = {
				truncation: {
					direction: "tail",
					truncatedBy: "lines",
					totalLines,
					totalBytes,
					outputLines: totalLines,
					outputBytes: totalBytes,
					artifactFailureDiagnostic: saved.failure,
					artifactFailureNoticeOwner: "body",
					artifactFailureNoticeText: failureNotice,
					noticeOwner: "body",
				},
			};
		}
		return {
			content: [{ type: "text", text }],
			details,
		};
	}
}
