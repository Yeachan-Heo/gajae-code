import { describe, expect, it, spyOn } from "bun:test";
import { MemoryBlobStore } from "@gajae-code/coding-agent/session/blob-store";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import {
	InvalidModelProfileOwnershipError,
	MODEL_PROFILE_OWNERSHIP_ENTRY,
} from "../../src/config/model-profile-ownership";

describe("lazy branch metadata", () => {
	it("leaves unrelated resident text unread until the full branch is requested", () => {
		const session = SessionManager.inMemory("/cwd");
		const text = "T".repeat(700_000);
		session.appendModelProfileOwnershipMarker({ kind: "profile", profile: "work" });
		session.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
		session.appendTtsrInjection(["first"]);
		const reads = spyOn(MemoryBlobStore.prototype, "getSync");
		try {
			expect(session.getInjectedTtsrRules()).toEqual(["first"]);
			expect(session.getModelProfileOwnershipMarker()).toEqual({ kind: "profile", profile: "work" });
			expect(reads).not.toHaveBeenCalled();
			expect(session.getBranch()[1]).toMatchObject({ message: { content: [{ type: "text", text }] } });
			expect(reads).toHaveBeenCalled();
		} finally {
			reads.mockRestore();
		}
	});

	it("tracks the selected lineage, preserving first rule order and latest ownership", () => {
		const session = SessionManager.inMemory("/cwd");
		session.appendModelProfileOwnershipMarker({ kind: "inherit" });
		const fork = session.appendTtsrInjection(["z", "a"]);
		session.appendModelProfileOwnershipMarker({ kind: "cleared" });
		const leaf = session.appendTtsrInjection(["a", "b"]);
		session.branch(fork);
		session.appendTtsrInjection(["c"]);
		expect(session.getInjectedTtsrRules()).toEqual(["z", "a", "c"]);
		expect(session.getModelProfileOwnershipMarker()).toEqual({ kind: "inherit" });
		session.branch(leaf);
		expect(session.getInjectedTtsrRules()).toEqual(["z", "a", "b"]);
		expect(session.getModelProfileOwnershipMarker()).toEqual({ kind: "cleared" });
	});

	it("does not hide an invalid ancestor behind a valid newer marker", () => {
		const session = SessionManager.inMemory("/cwd");
		session.appendCustomEntry(MODEL_PROFILE_OWNERSHIP_ENTRY, { kind: "profile", profile: "" });
		session.appendModelProfileOwnershipMarker({ kind: "inherit" });
		expect(() => session.getModelProfileOwnershipMarker()).toThrow(InvalidModelProfileOwnershipError);
	});
});
