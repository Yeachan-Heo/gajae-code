import { describe, expect, it } from "bun:test";
import { SessionManager } from "../src/session/session-manager";
import { MemorySessionStorage } from "../src/session/session-storage";

class WriteTrackingStorage extends MemorySessionStorage {
	writes = 0;

	override writeTextSync(filePath: string, content: string): void {
		this.writes++;
		super.writeTextSync(filePath, content);
	}
}

function sessionText(id: string, cwd = "/work/project", title = "title"): string {
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd, title })}\n${JSON.stringify({ type: "message", id: `${id}-message`, parentId: null, timestamp: "2026-01-01T00:01:00.000Z", message: { role: "user", content: "message", timestamp: 0 } })}\n`;
}

describe("G007 WS5 adversarial session inventory evidence", () => {
	it("tolerates corrupt and empty transcripts without writes, but inventories every valid session", async () => {
		const storage = new WriteTrackingStorage();
		const dir = "/foreign/sessions";
		storage.writeTextSync(`${dir}/corrupt.jsonl`, "{not json}\n");
		storage.writeTextSync(`${dir}/empty.jsonl`, "");
		for (let index = 0; index < 1_100; index++) {
			storage.writeTextSync(
				`${dir}/${index}.jsonl`,
				sessionText(`session-${index}`, "/deep/日本語/path", "漢字 title"),
			);
		}
		const writesBeforeOpen = storage.writes;
		const sessions = await SessionManager.listForResumePickerReadOnly("/work", dir, storage);
		expect(sessions).toHaveLength(1_100);
		expect(storage.writes).toBe(writesBeforeOpen);
	});
});
