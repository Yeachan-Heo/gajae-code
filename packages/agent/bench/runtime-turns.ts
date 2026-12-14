import type { Message } from "@gajae-code/ai";
import { MockModel } from "@gajae-code/ai/providers/mock";
import { Agent } from "../src/agent";
import { AppendOnlyContextManager } from "../src/append-only-context";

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
