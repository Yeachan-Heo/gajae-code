import { beforeAll, expect, test } from "bun:test";
import { visibleWidth } from "@gajae-code/tui";
import { SessionHub } from "../src/modes/components/session-hub";
import { SessionObserverOverlayComponent } from "../src/modes/components/session-observer-overlay";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import { IrcObservationLedger } from "../src/modes/irc-observation-ledger";
import { EMPTY_JOBS_SNAPSHOT } from "../src/modes/jobs-observer";
import { SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../src/task/types";
import { EventBus } from "../src/utils/event-bus";

beforeAll(() => initTheme());
function fixture() {
	const registry = new SessionObserverRegistry();
	registry.setMainSession();
	const bus = new EventBus();
	registry.subscribeToEventBus(bus);
	const ledger = new IrcObservationLedger();
	const actions: string[] = [];
	const close = () => {
		actions.push("editor");
	};
	const sessions = new SessionObserverOverlayComponent(registry, close, [], {
		startOnRoster: true,
		intervene: async (id, text) => {
			actions.push(`${id}:${text}`);
		},
	});
	const hub = new SessionHub(
		sessions,
		ledger,
		{
			getSnapshot: () => ({
				...EMPTY_JOBS_SNAPSHOT,
				monitors: [{ id: "watch", label: "Build", status: "running", startTime: 1 }],
				foldedJobs: [
					{
						id: "lost",
						kind: "bash",
						label: "CI",
						generation: "one",
						status: "failed",
						backgrounded: true,
						deliveryState: "failed-visible",
						errorText: "delivery failed",
					},
				],
			}),
			getMonitorOutput: () => "compiling",
			acknowledgeFailures() {
				actions.push("ack");
			},
			cancelMonitor(id) {
				actions.push(id);
				return true;
			},
			deleteCron() {
				throw Error("unexpected delete");
			},
		},
		["ctrl+x"],
		{ close, requestRender() {} },
	);
	const keys = (...keys: string[]) => {
		for (const key of keys) hub.handleInput(key);
	};
	const view = (width = 80) => {
		const rows = hub.render(width);
		for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
		return Bun.stripANSI(rows.join("\n"));
	};
	return { bus, keys, view, actions, ledger, hub };
}
const esc = "\x1b",
	back = "\x18",
	prev = "\x1b[Z";
test("mounted hub returns input to the same editor after browsing other tabs", () => {
	const registry = new SessionObserverRegistry();
	registry.setMainSession();
	let draft = "existing";
	const editor = {
		handleInput(key: string) {
			draft += key;
		},
	};
	let focus = editor;
	let hidden = 0;
	const controller = new SelectorController({
		editor,
		ircLedger: new IrcObservationLedger(),
		session: {},
		keybindings: { getKeys: () => ["ctrl+x"] },
		ui: {
			showOverlay: () => ({
				hide() {
					hidden++;
				},
			}),
			setFocus(component: typeof editor) {
				focus = component;
			},
			requestRender() {},
		},
	} as unknown as InteractiveModeContext);
	for (let i = 0; i < 2; i++) {
		controller.showSessionObserver(registry);
		for (const key of ["\t", "\t", "g", back]) focus.handleInput(key);
		expect(focus).toBe(editor);
		focus.handleInput("!");
	}
	expect(hidden).toBe(2);
	expect(draft).toBe("existing!!");
});
test("roster survives empty startup; tab switches retain target, input owns arrows and remapped back restores editor in order", () => {
	const { bus, keys, view, actions } = fixture();
	expect(view()).toContain("Sessions [0]");
	for (const id of ["검토", "review"])
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id, agent: "executor", status: "started", index: 0 });
	keys("j", "\r", "i", "draft", "\t", "\x1b[D");
	expect(view()).toContain("Steer 검토");
	keys(back, "\t", prev, "i");
	expect(view(120)).toContain("draft");
	keys(esc, "]", "i");
	expect(view()).not.toContain("draft");
	keys(esc, "[", "i");
	expect(view()).toContain("draft");
	keys(back, back);
	expect(view()).toContain("> [Task]");
	expect(actions).toEqual(["ack"]);
	keys(back);
	expect(actions).toEqual(["ack", "editor"]);
});
test("Jobs retains failure evidence, confirmation is local and cancellation requires consent", () => {
	const { keys, view, actions } = fixture();
	expect(actions).toEqual([]);
	keys("\x1b[C");
	expect(view()).toContain("CI");
	keys("\r", "j", "j", "j", "j", "\r");
	expect(view()).toContain("No, keep it");
	keys("\t", back);
	expect(view()).toContain("compiling");
	keys(esc);
	expect(view()).toContain("Build");
	expect(actions).toEqual(["ack"]);
	keys("\r", "j", "j", "j", "j", "\r", "y");
	expect(actions).toEqual(["ack", "watch"]);
	keys("j", "\r");
	expect(view()).toContain("delivery failed");
	keys(esc, esc);
	expect(actions.at(-1)).toBe("editor");
});
test("IRC counts only unseen retained observations and scrolls back without losing history", () => {
	const { keys, view, ledger } = fixture();
	for (let i = 0; i < 40; i++)
		ledger.observe(
			{ observationId: String(i), text: `검토 ${i}`, timestamp: 1, from: "alpha", to: "beta", kind: "incoming" },
			false,
		);
	expect(view()).toContain("40 unread");
	keys(prev);
	expect(view()).toContain("검토 39");
	expect(ledger.unreadCount).toBeGreaterThan(0);
	expect(ledger.unreadCount).toBeLessThan(40);
	keys("g");
	expect(view()).toContain("검토 0");
	keys("\t", "\x1b[D");
	expect(view()).toContain("검토 0");
	keys("G");
	expect(view()).toContain("검토 39");
	ledger.reset();
	expect(view()).toContain("No IRC");
	expect(ledger.unreadCount).toBe(0);
});
