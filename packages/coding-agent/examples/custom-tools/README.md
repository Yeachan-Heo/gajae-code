# Custom Tools Examples

Copying a factory to `~/.gjc/agent/tools/` or `<project>/.gjc/tools/` does not
register it in a new `gjc` or SDK session. The CLI's `--tools` flag selects
built-in tools. To make a custom tool available in `gjc`, declare it in a
[GJC plugin bundle](../../../../docs/gjc-plugins.md#manifest-gajae-pluginjson)
and [install the bundle](../../../../docs/gjc-plugins.md#installation).

## Usage

To call a tool directly from the SDK without a model, run
`bun add @gajae-code/coding-agent` in an empty directory. Save this factory as
`probe.ts`.

```typescript
import type { CustomToolFactory } from "@gajae-code/coding-agent";

const probe: CustomToolFactory = pi => ({
	name: "probe",
	label: "Probe",
	description: "Return a fixed reply",
	parameters: pi.zod.object({}),
	async execute() {
		return { content: [{ type: "text", text: "ok-probe" }] };
	},
});

export default probe;
```

`loadCustomTools` imports and runs the factories at the paths you supply, so
only load files you trust. It returns records containing each tool and its
source path. Pass the `.tool` values to `createAgentSession` to register them.
Save this as `run.ts` next to `probe.ts`.

```typescript
import { BUILTIN_TOOLS, createAgentSession } from "@gajae-code/coding-agent";
import { loadCustomTools } from "@gajae-code/coding-agent/extensibility/custom-tools";

const cwd = process.cwd();
const paths = [{ path: "./probe.ts" }];
const { tools, errors } = await loadCustomTools(paths, cwd, Object.keys(BUILTIN_TOOLS));
if (errors.length) throw new Error(errors.map(e => e.error).join("\n"));

const { session } = await createAgentSession({ cwd, customTools: tools.map(t => t.tool) });
try {
	const probe = session.getToolForExecution("probe");
	if (!probe || !session.getActiveToolNames().includes("probe")) {
		throw new Error("Probe is unavailable");
	}
	const { content } = await probe.execute("probe-1", {});
	if (content[0]?.type === "text") process.stdout.write(`${content[0].text}\n`);
} finally {
	await session.dispose();
}
```

Run `bun run.ts` from that directory. It prints `ok-probe`. Only this session
receives the tool.

## Writing Custom Tools

See [hello/index.ts](hello/index.ts) for a tool that takes a name, or the
[CodeGraph guide](../../../../docs/codegraph-custom-tool.md#2-add-the-custom-tool)
for a factory that calls a local CLI.

### Key Points

**Factory pattern:**

```typescript
import { Text } from "@gajae-code/tui";
import type { CustomToolFactory } from "@gajae-code/coding-agent";

const factory: CustomToolFactory = (pi) => ({
	name: "my_tool",
	label: "My Tool",
	description: "Tool description for LLM",
	parameters: pi.zod.object({
		action: pi.zod.enum(["list", "add"]),
	}),

	// Called on session start/switch/branch/clear
	onSession(event) {
		// Reconstruct state from event.entries
	},

	async execute(toolCallId, params) {
		return {
			content: [{ type: "text", text: "Result" }],
			details: {
				/* for rendering and state reconstruction */
			},
		};
	},
});

export default factory;
```
**Custom rendering:**

```typescript
renderCall(args, _options, theme) {
  return new Text(
    theme.fg("toolTitle", theme.bold("my_tool ")) + args.action,
    0, 0  // No padding - Box handles it
  );
},

renderResult(result, { expanded, isPartial }, theme) {
  if (isPartial) {
    return new Text(theme.fg("warning", "Working..."), 0, 0);
  }
  return new Text(theme.fg("success", "✓ Done"), 0, 0);
},
```

**Use `z.enum` for discriminated string tool args:**

```typescript
const { z } = pi.zod;

parameters: z.object({
	action: z.enum(["list", "add"]),
});
```
