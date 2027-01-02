import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReleaseConfirmation, releaseConfirmTitle } from "../src/SessionConnection";

const noop = () => {};
const render = (props: { running: boolean; queued: number; background?: number }) =>
	renderToStaticMarkup(<ReleaseConfirmation {...props} pending={false} onConfirm={noop} onCancel={noop} />);

describe("Release confirmation", () => {
	test("background work alone is named, and stopping it is the dangerous action", () => {
		const markup = render({ running: false, queued: 0, background: 2 });
		expect(markup).toContain("Releasing ends 2 background jobs or tasks in this conversation.");
		expect(markup).toContain("Stop and release");
		expect(markup).toContain('class="button danger"');
		expect(markup).not.toContain("queued message");
		expect(releaseConfirmTitle(true)).toBe("Release while it is working?");
	});

	test("one background job reads in the singular next to a running turn and queued messages", () => {
		const markup = render({ running: true, queued: 1, background: 1 });
		expect(markup).toContain("Releasing stops the current turn, as Stop does.");
		expect(markup).toContain("Releasing ends 1 background job or task in this conversation.");
		expect(markup).toContain("1 queued message goes back to the message box.");
	});

	test("queued messages alone keep the plain Release action", () => {
		const markup = render({ running: false, queued: 2 });
		expect(markup).toContain("2 queued messages go back to the message box.");
		expect(markup).not.toContain("Stop and release");
		expect(markup).not.toContain("background");
		expect(releaseConfirmTitle(false)).toBe("Release with queued messages?");
	});
});
