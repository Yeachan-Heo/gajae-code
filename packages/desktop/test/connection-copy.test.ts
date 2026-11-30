import { describe, expect, test } from "bun:test";
import { connection } from "../src/i18n/en/connection";

describe("conversation connection copy", () => {
	test("states the one-writer rule as the terminal's held-session warning does", () => {
		// The claim is exact: a held conversation is refused before it opens, as in the terminal.
		expect(connection["connection.heldTitle"]).toBe("This conversation is open in another process");
		expect(connection["connection.heldBody"]).toContain("Only one process can write a conversation at a time.");
		expect(connection["connection.holderTerminal"]).toBe("another terminal (pid {pid})");
		expect(connection["connection.holderApp"]).toBe("the Gajae Code app (pid {pid})");
	});

	test("says a terminal continues from the latest message", () => {
		expect(connection["connection.disconnectedBody"]).toContain("from its latest message");
		expect(connection["connection.confirmKept"]).toContain("from its latest message");
	});
});
