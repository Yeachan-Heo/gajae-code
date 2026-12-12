export type PrimaryControlSurface = "cli" | "sdk";

const primaryControlSurfaceByOptions = new WeakMap<object, PrimaryControlSurface>();
const cliParentInputs = new WeakMap<object, { storage: object; registry: object; registration: object }>();

/** @internal Only the CLI's exact store pair and identity-sync extension are transferable. */
export function markInteractiveParent(options: object, storage: object, registry: object, registration: object): void {
	cliParentInputs.set(options, { storage, registry, registration });
}

export function isInteractiveParent(options: {
	authStorage?: object;
	modelRegistry?: object;
	extensions?: object[];
}): boolean {
	const inputs = cliParentInputs.get(options);
	return (
		inputs !== undefined &&
		primaryControlSurfaceFor(options) === "cli" &&
		inputs.storage === options.authStorage &&
		inputs.registry === options.modelRegistry &&
		options.extensions?.length === 1 &&
		options.extensions[0] === inputs.registration
	);
}

/** @internal Trusted CLI bootstrap hook; ordinary SDK callers remain SDK-owned. */
export function setPrimaryControlSurface(options: object, surface: PrimaryControlSurface): void {
	primaryControlSurfaceByOptions.set(options, surface);
}

export function primaryControlSurfaceFor(options: object): PrimaryControlSurface {
	return primaryControlSurfaceByOptions.get(options) ?? "sdk";
}
