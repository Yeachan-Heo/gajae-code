import { CustomApiRegistry } from "../src/api-registry";
import { completeBatch } from "../src/completion-batch";
import { MOCK_API, MockModel, streamMock } from "../src/providers/mock";
import { completeSimple } from "../src/stream";

// Same input and simulated network wait for serial, existing concurrent and batch clients.
const customApiRegistry = new CustomApiRegistry();
customApiRegistry.register(MOCK_API, streamMock);
const options = { customApiRegistry, apiKey: "mock" };
const count = 2048;
const delayMs = 20;
for (const mode of ["serial", "promise-all", "batch"] as const) {
 const model = new MockModel({handler:{content:["ok"],delayMs}});
 const requests = Array.from({length:count},()=>({model,context:{messages:[]},options}));
 const start = performance.now();
 const run = ({context}: typeof requests[number]) => completeSimple(model,context,options);
 const replies = [];
 if(mode === "serial") {
 for(const request of requests) replies.push(await run(request));
 } else if(mode === "promise-all") replies.push(...await Promise.all(requests.map(run)));
 else for(const {result} of await completeBatch(requests,{concurrency:count})) {
 if(result.status === "rejected") throw result.reason;
 replies.push(result.value);
 }
 const elapsed = performance.now()-start;
 if(replies.length !== count || model.calls.length !== count || replies.some(reply=>reply.stopReason!=="stop")) throw new Error("Incomplete benchmark");
 console.log({mode,count,delayMs,elapsed,rps:1000*count/elapsed});
}
