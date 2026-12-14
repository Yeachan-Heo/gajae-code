import type { Message } from "@gajae-code/ai";
import { MockModel } from "@gajae-code/ai/providers/mock";
import { Agent } from "../src/agent";
import { AppendOnlyContextManager } from "../src/append-only-context";

// bun packages/agent/bench/runtime-turns.ts --check
// Fresh processes keep the parent runner's heap and warmup out of each sample.
if (process.argv.includes("--check")) {
	for (const mixed of [false, true]) {
		const times: number[] = [];
		const rss: number[] = [];
		for (let i = 0; i < 5; i++) {
			const child = Bun.spawnSync([process.execPath, import.meta.path, ...(mixed ? ["--mixed"] : [])]);
			if (child.exitCode !== 0) throw new Error(`Benchmark failed: ${child.stderr.toString()}`);
			const row = JSON.parse(child.stdout.toString());
			if (row.mixed !== mixed || row.turns !== 100 || row.history !== 2200 || row.log !== 2199 ||
				!Number.isFinite(row.elapsedMs) || row.elapsedMs <= 0 || !Number.isSafeInteger(row.after.rss) || row.after.rss <= 0) {
				throw new Error("Invalid runtime sample");
			}
			times.push(row.elapsedMs);
			rss.push(row.after.rss);
		}
		const elapsedMs = times.sort((a,b)=>a-b)[2]!;
		const rssBytes = rss.sort((a,b)=>a-b)[2]!;
		console.log(JSON.stringify({mixed, runs: times.length, medianMs: elapsedMs, medianRssBytes: rssBytes}));
		if (!mixed && (elapsedMs > 65 || rssBytes > 150_000_000)) process.exitCode = 1;
	}
	process.exit(process.exitCode || 0);
}

// Measure a seeded child session without network waits or accumulating mock call records.
const mixed = process.argv.includes("--mixed");
const seed = Array.from({length:2000},(_,timestamp):Message=>{
 const text = `${timestamp}:${"context ".repeat(64)}`;
 if(mixed && timestamp%4===1) return {role:"toolResult",toolCallId:`tool-${timestamp}`,toolName:"read",content:[{type:"text",text:text.repeat(4)}],isError:false,timestamp};
 if(mixed && timestamp%4===2) return {role:"user",content:[{type:"text",text}],timestamp};
 return {role:"user", content:text,timestamp};
});
const manager = new AppendOnlyContextManager();
manager.seedNormalizedMessages(seed);
const model = new MockModel({handler:{content:["ok"]}});
const agent = new Agent({initialState:{model,messages:seed.slice()},streamFn:model.stream,appendOnlyContext:manager});
Bun.gc(true);
const before = process.memoryUsage();
const turns = 100;
const start = performance.now();
for(let i=0;i<turns;i++) {
 await agent.prompt(`turn ${i}`);
 if(model.calls.length!==1 || model.calls[0]?.context.messages.length!==seed.length+2*i+1 || agent.state.messages.at(-1)?.role!=="assistant") throw new Error(`invalid turn ${i}`);
 model.reset();
}
const elapsedMs = performance.now()-start;
Bun.gc(true);
console.log(JSON.stringify({mixed,turns,elapsedMs,before,after:process.memoryUsage(),maxRSS:process.resourceUsage().maxRSS,history:agent.state.messages.length,log:manager.log.length}));
