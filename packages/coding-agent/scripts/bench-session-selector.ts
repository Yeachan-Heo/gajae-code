import { SessionSelectorComponent } from "../src/modes/components/session-selector";
import { initTheme } from "../src/modes/theme/theme";
import type { SessionInfo } from "../src/session/session-manager";

await initTheme();
const sessions: SessionInfo[] = Array.from({ length: 2000 }, (_, i) => ({
	id: `session-${i}`,
	path: `/tmp/session-${i}.jsonl`,
	cwd: "/tmp/project",
	title: `Development session ${i}`,
	starred: false,
	firstMessage: `Investigate module ${i % 20} and run tests`,
	allMessagesText: `Development investigation ${i} with implementation and regression tests`,
	created: new Date(0),
	modified: new Date(0),
	messageCount: 1,
	size: 1000,
}));
const picker = new SessionSelectorComponent(
	sessions,
	() => {},
	() => {},
	() => {},
);
for (const query of ["development", "module 19", "dvlpmnt", "no-match-zzzz"]) {
	const samples: number[] = [];
	for (let i = 0; i < 120; i++) {
		picker.handleInput("\u0015");
		const start = performance.now();
		picker.handleInput(query);
		const elapsed = performance.now() - start;
		if (i >= 20) samples.push(elapsed);
	}
	samples.sort((a, b) => a - b);
	process.stdout.write(
		`${JSON.stringify({ query, sessions: sessions.length, samples: samples.length, medianMs: samples[50], p95Ms: samples[95] })}\n`,
	);
}
