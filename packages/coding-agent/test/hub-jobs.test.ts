import { beforeAll, describe, expect, test } from "bun:test";
import { KeybindingsManager } from "../src/config/keybindings";
import { SessionHub } from "../src/modes/components/session-hub";
import { SessionObserverOverlayComponent } from "../src/modes/components/session-observer-overlay";
import { IrcObservationLedger } from "../src/modes/irc-observation-ledger";
import { EMPTY_JOBS_SNAPSHOT, type JobsSnapshot } from "../src/modes/jobs-observer";
import { SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme } from "../src/modes/theme/theme";

beforeAll(() => initTheme());

function createHub(snapshot: JobsSnapshot = EMPTY_JOBS_SNAPSHOT) {
	let closes = 0;
	const sessions = new SessionObserverOverlayComponent(new SessionObserverRegistry(), () => {}, [], {
		startOnRoster: true,
	});
	const hub = new SessionHub(
		sessions,
		new IrcObservationLedger(),
		{
			acknowledgeFailures: () => {},
			getSnapshot: () => snapshot,
			getMonitorOutput: () => "first\nlatest output",
			cancelMonitor: () => false,
			deleteCron: () => false,
		},
		[],
		{
			close: () => {
				closes++;
			},
			requestRender: () => {},
		},
		"Jobs",
	);
	return { hub, sessions, closes: () => closes };
}

describe("Hub Jobs", () => {
	test("uses Alt+T as the sole default Jobs shortcut", () => {
		expect(KeybindingsManager.inMemory().getKeys("app.tasks.toggle")).toEqual(["alt+t"]);
	});

	test("renders an empty Jobs tab and returns to the composer on Escape", () => {
		const fixture = createHub();
		try {
			expect(fixture.hub.render(100).join("\n")).toContain("[Jobs 0]");
			fixture.hub.handleInput("\x1b");
			expect(fixture.closes()).toBe(1);
		} finally {
			fixture.sessions.dispose();
		}
	});

	test("renders monitor state and output through Jobs detail without closing the Hub", () => {
		const fixture = createHub({
			...EMPTY_JOBS_SNAPSHOT,
			monitors: [{ id: "job-1", label: "tail logs", status: "running", startTime: 1 }],
		});
		try {
			expect(fixture.hub.render(100).join("\n")).toContain("tail logs");
			fixture.hub.handleInput("\r");
			const detail = fixture.hub.render(100).join("\n");
			expect(detail).toContain("running");
			expect(detail).toContain("latest output");
			fixture.hub.handleInput("\x1b");
			expect(fixture.closes()).toBe(0);
			expect(fixture.hub.render(100).join("\n")).toContain("tail logs");
			fixture.hub.handleInput("\x1b");
			expect(fixture.closes()).toBe(1);
		} finally {
			fixture.sessions.dispose();
		}
	});
});
