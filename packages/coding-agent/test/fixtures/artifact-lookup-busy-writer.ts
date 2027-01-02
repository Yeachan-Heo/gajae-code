import * as fsSync from "node:fs";
import * as path from "node:path";

const [dir] = process.argv.slice(2);
if (!dir || !process.send) throw new Error("Expected busy artifact root arguments");

let count = 0;
let stopped = false;

function send(message: Record<string, unknown>): void {
	process.send!(message);
}

function writeNext(): void {
	if (stopped) return;
	try {
		fsSync.writeFileSync(path.join(dir, `busy-${process.pid}-${count++}`), "", { flag: "wx", mode: 0o600 });
	} catch (error) {
		send({ event: "error", message: error instanceof Error ? error.message : String(error) });
		process.exit(1);
	}
	if (!stopped) setTimeout(writeNext, 1);
}

writeNext();
send({ event: "ready" });

process.on("disconnect", () => process.exit(0));
process.on("message", raw => {
	const message = raw as { command?: string; id?: string };
	if (message.command === "count") {
		send({ event: "count", id: message.id, value: count });
		return;
	}
	if (message.command === "close") {
		stopped = true;
		send({ event: "closed", value: count });
		setTimeout(() => process.exit(0), 10);
	}
});
