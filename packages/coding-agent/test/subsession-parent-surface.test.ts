import { describe, expect, test } from "bun:test";
import {
	isInteractiveParent,
	markHostedParent,
	markInteractiveParent,
	markLifecycleParent,
	markPrintParent,
	setPrimaryControlSurface,
	trustedParentSurfaceFor,
} from "../src/session/primary-control-surface";

function surfaceOptions() {
	const registration = {};
	const options = { authStorage: {}, modelRegistry: {}, extensions: [registration] };
	return { options, registration };
}

describe("trusted parent surface provenance", () => {
	test("print parent requires the exact trusted store and extension identity", () => {
		const { options, registration } = surfaceOptions();
		setPrimaryControlSurface(options, "cli");
		markPrintParent(options, options.authStorage, options.modelRegistry, registration);
		expect(trustedParentSurfaceFor(options)).toBe("print");
		expect(isInteractiveParent(options)).toBe(false);
		expect(trustedParentSurfaceFor({ ...options })).toBeUndefined();
		expect(
			trustedParentSurfaceFor({
				...options,
				authStorage: {},
			}),
		).toBeUndefined();
		expect(
			trustedParentSurfaceFor({
				...options,
				extensions: [registration, {}],
			}),
		).toBeUndefined();
	});

	test("interactive CLI remains distinct from print and ordinary SDK options", () => {
		const { options, registration } = surfaceOptions();
		const sdkOptions = surfaceOptions();
		setPrimaryControlSurface(options, "cli");
		markInteractiveParent(options, options.authStorage, options.modelRegistry, registration);
		expect(trustedParentSurfaceFor(options)).toBe("cli");
		expect(isInteractiveParent(options)).toBe(true);
		expect(trustedParentSurfaceFor(sdkOptions.options)).toBeUndefined();
		expect(isInteractiveParent(sdkOptions.options)).toBe(false);
	});

	test("broker lifecycle provenance names ACP and authenticated hosted children separately", () => {
		const acp = {};
		markLifecycleParent(acp);
		expect(trustedParentSurfaceFor(acp)).toBe("acp");
		expect(isInteractiveParent(acp)).toBe(false);
		const hosted = { inheritedContext: { installed: true } };
		markHostedParent(hosted);
		expect(trustedParentSurfaceFor(hosted)).toBe("hosted");
		const withoutContext = {};
		markHostedParent(withoutContext);
		expect(trustedParentSurfaceFor(withoutContext)).toBeUndefined();
	});
});
