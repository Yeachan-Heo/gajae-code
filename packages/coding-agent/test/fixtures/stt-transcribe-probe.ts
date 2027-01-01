import { transcribe } from "../../src/stt/transcriber";

const args = process.argv.slice(2);
const audioPath = args[0] ?? "";

function flagNumber(name: string): number | undefined {
	const index = args.indexOf(name);
	if (index < 0) return undefined;
	const value = Number(args[index + 1]);
	return Number.isFinite(value) ? value : undefined;
}

function flagString(name: string): string | undefined {
	const index = args.indexOf(name);
	return index < 0 ? undefined : args[index + 1];
}

const audioDurationSeconds = flagNumber("--duration");
const abortAfterFile = flagString("--abort-after-file");
const controller = new AbortController();
const started = Date.now();

async function writeLine(value: unknown): Promise<void> {
	await new Promise<void>(resolve => process.stdout.write(`${JSON.stringify(value)}\n`, () => resolve()));
}

if (abortAfterFile !== undefined) {
	void (async () => {
		while (!(await Bun.file(abortAfterFile).exists())) await Bun.sleep(10);
		controller.abort();
	})();
}

try {
	const text = await transcribe(audioPath, {
		audioDurationSeconds,
		signal: abortAfterFile === undefined ? undefined : controller.signal,
	});
	await writeLine({ ok: true, text, elapsedMs: Date.now() - started });
} catch (error) {
	const caught = error instanceof Error ? error : new Error(String(error));
	await writeLine({
		ok: false,
		name: caught.name,
		message: caught.message,
		code: (caught as { code?: string }).code ?? null,
		elapsedMs: Date.now() - started,
	});
}
process.exit(0);
