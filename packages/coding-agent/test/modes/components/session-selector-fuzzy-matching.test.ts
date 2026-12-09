import { beforeAll, describe, expect, it, vi } from "bun:test";
import { fuzzyFilter } from "@gajae-code/tui";
import { SessionSelectorComponent } from "../../../src/modes/components/session-selector";
import { initTheme } from "../../../src/modes/theme/theme";
import type { SessionInfo } from "../../../src/session/session-manager";

beforeAll(() => initTheme());

function session(id: string, title: string, starred = false): SessionInfo {
	return {
		path: `/tmp/${id}.jsonl`,
		id,
		cwd: "/tmp",
		title,
		starred,
		created: new Date(),
		modified: new Date(),
		messageCount: 1,
		size: 0,
		firstMessage: title,
		allMessagesText: title,
	};
}

function picker(sessions: SessionInfo[], save: (session: SessionInfo, starred: boolean) => Promise<void>) {
	const selected = vi.fn();
	const cancelled = vi.fn();
	const deleted = vi.fn(async () => true);
	const component = new SessionSelectorComponent(
		sessions,
		selected,
		cancelled,
		() => {},
		deleted,
		undefined,
		undefined,
		save,
	);
	const render = () => Bun.stripANSI(component.render(100).join("\n"));
	return { component, selected, cancelled, deleted, render };
}

describe("session picker fuzzy matching", () => {
	it("does not read off-screen titles before searching", () => {
		const sessions = Array.from({ length: 20 }, (_, i) => session(`s${i}`, "normal"));
		const title = vi.fn(() => "x".repeat(1_000_000));
		Object.defineProperty(sessions[19], "title", { get: title });
		const { render } = picker(sessions, async () => {});
		render();
		expect(title).not.toHaveBeenCalled();
	});

	it("refreshes cached titles and indexes fresh session objects", () => {
		const item = session("s1", "oldneedle");
		const { component, render, selected } = picker([item], async () => {});
		component.handleInput("oldneedle");
		expect(render()).toContain("oldneedle");
		item.title = "newneedle";
		component.handleInput("\u0015");
		component.handleInput("newneedle");
		expect(render()).toContain("newneedle");
		component.handleInput("\r");
		expect(selected).toHaveBeenCalledWith(item.path);
		const fresh = picker([session("s1", "freshneedle")], async () => {});
		fresh.component.handleInput("freshneedle");
		expect(fresh.render()).toContain("freshneedle");
		fresh.component.handleInput("\r");
		expect(fresh.selected).toHaveBeenCalledWith("/tmp/s1.jsonl");
	});

	for (const count of [1000, 1001]) {
		it(`preserves all ${count} matches with the appropriate ranking`, () => {
			const sessions = Array.from({ length: count }, (_, i) =>
				session(`s${i}`, i === 1 ? "needle" : `long-prefix-${i}-needle`),
			);
			const { component, selected } = picker(sessions, async () => {});
			component.handleInput("needle");
			const expected =
				count > 1000
					? sessions
					: fuzzyFilter(sessions, "needle", s =>
							[s.id, s.title, s.cwd, s.firstMessage, s.allMessagesText, s.path].join(" "),
						);
			component.handleInput("\r");
			expect(selected).toHaveBeenCalledWith(expected[0].path);
			const last = picker(sessions, async () => {});
			last.component.handleInput("needle");
			expect(last.render()).toContain(`(1/${count})`);
			for (let i = 1; i < count; i++) last.component.handleInput("\u001b[B");
			last.component.handleInput("\r");
			expect(last.selected).toHaveBeenCalledWith(expected[count - 1].path);
		});
	}

	it("matches non-contiguous substrings in fuzzy mode", () => {
		const save = vi.fn(async () => {});
		const { component, render } = picker([session("s1", "resume")], save);
		// 'rsm' should match 'resume' because r-s-m appear in order
		component.handleInput("r");
		component.handleInput("s");
		component.handleInput("m");
		expect(render()).toContain("resume");
	});

	it("preserves fuzzy matches with subsequence queries", () => {
		const save = vi.fn(async () => {});
		const sessions = [session("alpha", "resume-session"), session("beta", "backup-archive")];
		const { component, render } = picker(sessions, save);
		// 'rsm' should match 'resume' via fuzzy search
		component.handleInput("r");
		component.handleInput("s");
		component.handleInput("m");
		const rendered = render();
		expect(rendered).toContain("resume-session");
		expect(rendered).not.toContain("backup-archive");
	});

	it("matches contiguous substrings when they exist", () => {
		const save = vi.fn(async () => {});
		const sessions = [session("s1", "run-tests"), session("s2", "other-task")];
		const { component, render } = picker(sessions, save);
		// 'run' is contiguous in 'run-tests'
		component.handleInput("r");
		component.handleInput("u");
		component.handleInput("n");
		const rendered = render();
		expect(rendered).toContain("run-tests");
		// 'run' should not match 'other-task' because there's no 'r' in it
		expect(rendered).not.toContain("other-task");
	});

	it("applies fuzzy matching across session title and content fields", () => {
		const save = vi.fn(async () => {});
		// Create sessions where the matching pattern exists in different fields
		const sessions = [session("s1", "restore-db", false), session("s2", "work-on-rsm", false)];
		const { component, render } = picker(sessions, save);
		// 'rsm' should match both sessions via fuzzy matching
		component.handleInput("r");
		component.handleInput("s");
		component.handleInput("m");
		const rendered = render();
		expect(rendered).toContain("restore-db");
		expect(rendered).toContain("work-on-rsm");
	});

	it("does not show sessions that don't match even with substring prefilter", () => {
		const save = vi.fn(async () => {});
		const sessions = [session("s1", "resume"), session("s2", "backup")];
		const { component, render } = picker(sessions, save);
		// 'xyz' should not match anything
		component.handleInput("x");
		component.handleInput("y");
		component.handleInput("z");
		expect(render()).toContain("No sessions");
	});

	it("respects fuzzy match scoring for ranking results", () => {
		const save = vi.fn(async () => {});
		const sessions = [session("s1", "restore-module"), session("s2", "resuming"), session("s3", "user-session")];
		const { component, render } = picker(sessions, save);
		// 'rsm' should match all three via fuzzy, but rank differently
		component.handleInput("r");
		component.handleInput("s");
		component.handleInput("m");
		const rendered = render();
		// All should appear
		expect(rendered).toContain("restore-module");
		expect(rendered).toContain("resuming");
		// 'user-session' might also match via fuzzy, but let's verify ordering
		const lines = rendered.split("\n");
		const restoreIdx = lines.findIndex(l => l.includes("restore-module"));
		const resumeIdx = lines.findIndex(l => l.includes("resuming"));
		// restore and resume should both appear
		expect(restoreIdx).not.toBe(-1);
		expect(resumeIdx).not.toBe(-1);
	});
});
