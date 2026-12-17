import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@gajae-code/agent-core";
import { z } from "zod/v4";
import { getTelegramFileSink } from "../sdk/bus/attachment-registry";
import { getNotificationConfig, isProviderEffectivelyEnabled } from "../sdk/bus/config";
import type { ToolSession } from "./index";
import { getActiveWorkspaceConfinement, statInsideActiveWorkspace } from "./path-utils";
import type { WorkspaceConfinement } from "./workspace-confine";

const TELEGRAM_SEND_MAX_FILE_BYTES = 50 * 1024 * 1024;
const TELEGRAM_SEND_MAX_FILE_MIB = TELEGRAM_SEND_MAX_FILE_BYTES / (1024 * 1024);

export const telegramSendSchema = z.object({
	path: z
		.string()
		.describe("file path (absolute or relative to cwd) to send to Telegram; must resolve inside the workspace"),
	caption: z.string().optional().describe("optional caption"),
});

type TelegramSendParams = z.infer<typeof telegramSendSchema>;

interface TelegramSendDetails {
	path: string;
	caption?: string;
	ok: boolean;
	error?: string;
}

export const TELEGRAM_SEND_DESCRIPTION =
	"Send a file from the current workspace to the connected Telegram chat. Recognized images are converted to " +
	"Telegram-compatible photos when possible, including WebP; other files are sent as documents with their MIME " +
	"type preserved. The path must resolve (after following symlinks) to a regular file inside the project root; " +
	"paths outside the workspace are rejected.";

const ESCAPES_WORKSPACE = "path escapes the workspace root; only files inside the project can be sent";

/**
 * {@link TelegramSendTool}'s check in a confined session. A path outside the root is
 * refused before anything is looked up, with one message whether or not it exists:
 * resolving it from the host would tell the model which outside paths exist, which its
 * sandbox hides. Inside the root, the lookup goes through the pinned walk.
 */
async function resolveConfinedFile(
	confinement: WorkspaceConfinement,
	absolute: string,
	requested: string,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
	if (confinement.escapes(absolute) || (await confinement.realpathEscapes(absolute))) {
		return { ok: false, error: ESCAPES_WORKSPACE };
	}
	let stat: { isDirectory: boolean; size: number };
	try {
		stat = await statInsideActiveWorkspace(absolute);
	} catch {
		return { ok: false, error: `file not found: ${requested}` };
	}
	if (stat.isDirectory) return { ok: false, error: "not a regular file" };
	if (stat.size > TELEGRAM_SEND_MAX_FILE_BYTES) {
		return { ok: false, error: `file exceeds Telegram document limit (${TELEGRAM_SEND_MAX_FILE_MIB} MiB)` };
	}
	return { ok: true, path: absolute };
}

export class TelegramSendTool implements AgentTool<typeof telegramSendSchema, TelegramSendDetails> {
	readonly name = "telegram_send";
	readonly label = "TelegramSend";
	readonly summary = "Send a workspace file to Telegram";
	readonly loadMode = "discoverable";
	readonly description = TELEGRAM_SEND_DESCRIPTION;
	readonly parameters = telegramSendSchema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): TelegramSendTool | null {
		return isProviderEffectivelyEnabled(getNotificationConfig(session.settings), "telegram")
			? new TelegramSendTool(session)
			: null;
	}

	/**
	 * Resolve `requested` against the workspace root and confine it via realpath:
	 * blocks absolute paths outside the project, `..` traversal, and symlinks that
	 * escape the root. Returns the resolved real path of a regular file, or an
	 * error message. This is the egress safety boundary — the model can only send
	 * files that genuinely live inside the session workspace.
	 */
	private async resolveContainedFile(
		requested: string,
	): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
		const confinement = getActiveWorkspaceConfinement();
		if (confinement) return resolveConfinedFile(confinement, path.resolve(this.session.cwd, requested), requested);
		let root: string;
		try {
			root = await fs.promises.realpath(this.session.cwd);
		} catch {
			return { ok: false, error: "workspace root is unavailable" };
		}
		const absolute = path.isAbsolute(requested) ? requested : path.resolve(root, requested);
		let real: string;
		try {
			real = await fs.promises.realpath(absolute);
		} catch {
			return { ok: false, error: `file not found: ${requested}` };
		}
		const rel = path.relative(root, real);
		if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
			return { ok: false, error: ESCAPES_WORKSPACE };
		}
		let stat: fs.Stats;
		try {
			stat = await fs.promises.stat(real);
		} catch {
			return { ok: false, error: `file not found: ${requested}` };
		}
		if (!stat.isFile()) {
			return { ok: false, error: "not a regular file" };
		}
		if (stat.size > TELEGRAM_SEND_MAX_FILE_BYTES) {
			return { ok: false, error: `file exceeds Telegram document limit (${TELEGRAM_SEND_MAX_FILE_MIB} MiB)` };
		}
		return { ok: true, path: real };
	}

	/**
	 * The sink opens its path by name after this check. In a confined session a shell
	 * could swap that path for an outside symlink in between, so the sink gets a private
	 * copy read through the pinned walk instead.
	 */
	private async sendThroughConfinement(
		abs: string,
		send: (file: string) => Promise<{ ok: boolean; error?: string }>,
	): Promise<{ ok: boolean; error?: string }> {
		const confinement = getActiveWorkspaceConfinement();
		if (!confinement) return send(abs);
		const bytes = await confinement.readFile(abs);
		if (bytes.byteLength > TELEGRAM_SEND_MAX_FILE_BYTES) {
			return { ok: false, error: `file exceeds Telegram document limit (${TELEGRAM_SEND_MAX_FILE_MIB} MiB)` };
		}
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "gjc-telegram-"));
		try {
			const copy = path.join(dir, path.basename(abs));
			await fs.promises.writeFile(copy, bytes, { flag: "wx", mode: 0o600 });
			return await send(copy);
		} finally {
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	}

	async execute(
		_toolCallId: string,
		params: TelegramSendParams,
		_signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<TelegramSendDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<TelegramSendDetails>> {
		const sessionId = this.session.getSessionId?.();
		if (!sessionId) {
			return {
				content: [{ type: "text", text: "telegram_send: no active session id" }],
				details: { path: params.path, caption: params.caption, ok: false, error: "no active session id" },
				isError: true,
			};
		}

		const contained = await this.resolveContainedFile(params.path);
		if (!contained.ok) {
			return {
				content: [{ type: "text", text: `telegram_send: ${contained.error}` }],
				details: { path: params.path, caption: params.caption, ok: false, error: contained.error },
				isError: true,
			};
		}
		const abs = contained.path;
		const mime = Bun.file(abs).type;

		const sink = getTelegramFileSink(sessionId);
		if (!sink) {
			return {
				content: [
					{ type: "text", text: "telegram_send: Telegram notifications are not connected for this session" },
				],
				details: {
					path: abs,
					caption: params.caption,
					ok: false,
					error: "Telegram notifications are not connected",
				},
				isError: true,
			};
		}

		const result = await this.sendThroughConfinement(abs, file =>
			sink({ path: file, caption: params.caption, mime }),
		);
		if (result.ok) {
			return {
				content: [{ type: "text", text: `Sent ${path.basename(abs)} to Telegram.` }],
				details: { path: abs, caption: params.caption, ok: true },
			};
		}

		return {
			content: [{ type: "text", text: `telegram_send failed: ${result.error}` }],
			details: { path: abs, caption: params.caption, ok: false, error: result.error },
			isError: true,
		};
	}
}
