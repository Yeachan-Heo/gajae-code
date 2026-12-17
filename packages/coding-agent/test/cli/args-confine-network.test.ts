import { describe, expect, it } from "bun:test";
import { parseArgs } from "../../src/cli/args";

describe("--confine-network CLI parsing", () => {
	it("parses each allowed value alongside --confine", () => {
		for (const mode of ["none", "internet", "open"] as const) {
			expect(parseArgs(["--confine", "--confine-network", mode])).toMatchObject({
				confine: true,
				confineNetwork: mode,
			});
		}
	});

	it("supports the --flag=value form", () => {
		expect(parseArgs(["--confine", "--confine-network=internet"])).toMatchObject({
			confine: true,
			confineNetwork: "internet",
		});
	});

	it("leaves confineNetwork unset without the flag", () => {
		expect(parseArgs(["--confine"]).confineNetwork).toBeUndefined();
	});

	it("rejects --confine-network without --confine", () => {
		expect(() => parseArgs(["--confine-network", "internet"])).toThrow("--confine-network requires --confine");
	});

	it("rejects an unknown --confine-network value", () => {
		expect(() => parseArgs(["--confine", "--confine-network", "lan"])).toThrow(
			"invalid --confine-network value: lan (expected none, internet, or open)",
		);
	});

	it("requires a value", () => {
		expect(() => parseArgs(["--confine", "--confine-network"])).toThrow("--confine-network requires a value");
	});
});
