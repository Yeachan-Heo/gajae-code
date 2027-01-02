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
	const registry = new SessionObserverRegistry();
	registry.setMainSession();
	const sessions = new SessionObserverOverlayComponent(registry, () => {}, [], {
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

	test("renders an empty Jobs tab and returns to Main on Escape without closing", () => {
		const fixture = createHub();
		try {
			expect(fixture.hub.render(100).join("\n")).toContain("[Jobs 0]");
			fixture.hub.handleInput("\x1b");
			expect(fixture.hub.focus).toBe("main");
			expect(fixture.closes()).toBe(0);
			expect(fixture.hub.render(100).join("\n")).toContain("Live Main pane");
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
			expect(fixture.hub.focus).toBe("main");
			expect(fixture.closes()).toBe(0);
		} finally {
			fixture.sessions.dispose();
		}
	});

	test("Jobs summary deduplicates a running monitor that also appears as a job snapshot", () => {
		const fixture = createHub({
			...EMPTY_JOBS_SNAPSHOT,
			monitors: [{ id: "job-1", generation: "g1", label: "tail logs", status: "running", startTime: 1 }],
			jobs: [
				{
					id: "job-1",
					kind: "bash",
					label: "tail logs",
					status: "running",
					generation: "g1",
					backgrounded: false,
					deliveryState: "pending",
				},
			],
			activeMonitorCount: 1,
		});
		try {
			const view = Bun.stripANSI(fixture.hub.render(140).join("\n"));
			expect(view).toContain("Running 1");
			expect(view).not.toContain("Running 2");
		} finally {
			fixture.sessions.dispose();
		}
	});

	test("Jobs detail hint names only the Jobs-list escape destination", () => {
		const fixture = createHub({
			...EMPTY_JOBS_SNAPSHOT,
			monitors: [{ id: "job-1", label: "tail logs", status: "running", startTime: 1 }],
		});
		try {
			const list = Bun.stripANSI(fixture.hub.render(100).join("\n"));
			expect(list).toContain("Esc:main");
			fixture.hub.handleInput("\r");
			const detail = Bun.stripANSI(fixture.hub.render(100).join("\n"));
			expect(detail).toContain("Esc:list");
			expect(detail).not.toContain("Esc:main");
			fixture.hub.handleInput("\x1b");
			expect(Bun.stripANSI(fixture.hub.render(100).join("\n"))).toContain("Esc:main");
		} finally {
			fixture.sessions.dispose();
		}
	});
});
