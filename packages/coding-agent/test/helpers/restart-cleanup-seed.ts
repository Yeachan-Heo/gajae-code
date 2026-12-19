import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FRESH_AUDIT_RESTART_MESSAGE_TYPE } from "../../src/fresh-audit/evidence";
import type { FreshAuditRestartCleanupIntent } from "../../src/fresh-audit/restart-cleanup";
import { CURRENT_SESSION_VERSION } from "../../src/sdk/session-readonly/format";
import type { CustomMessageEntry, SessionHeader } from "../../src/session/session-manager";

export async function writeRestartCleanupSeed(
	cwd: string,
	details: FreshAuditRestartCleanupIntent,
	entry: Pick<CustomMessageEntry, "id" | "parentId" | "timestamp">,
	content: string,
): Promise<string> {
	const sessionFile = path.join(await fs.realpath(cwd), `restart-cleanup-seed-${details.seedId}.jsonl`);
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: details.successorSessionId,
		timestamp: entry.timestamp,
		cwd,
	};
	const seed: CustomMessageEntry<FreshAuditRestartCleanupIntent> = {
		...entry,
		type: "custom_message",
		customType: FRESH_AUDIT_RESTART_MESSAGE_TYPE,
		content,
		details,
		display: true,
		attribution: "user",
	};
	await fs.writeFile(sessionFile, `${JSON.stringify(header)}\n${JSON.stringify(seed)}\n`, { mode: 0o600, flag: "wx" });
	return sessionFile;
}
