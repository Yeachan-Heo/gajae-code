import { expect, it } from "bun:test";

it("defers Babel and Readability until their features execute", async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
			const evalModule = await import("./packages/coding-agent/src/eval/js/context-manager.ts");
			const browser = await import("./packages/coding-agent/src/tools/browser.ts");
			const loaded = () => ({
				babel: Object.keys(require.cache).some(path => path.includes("/@babel/parser/")),
				readability: Object.keys(require.cache).some(path => path.includes("/@mozilla/readability/")),
			});
			const startup = loaded();
			const rewritten = evalModule.wrapCode("40 + 2");
			const afterEval = loaded();
			const article = await browser.extractReadableFromHtml(
				"<html><head><title>Probe</title></head><body><article><p>Readable probe content.</p></article></body></html>",
				"https://example.com", "text",
			);
			process.stdout.write(JSON.stringify({ startup, afterEval, afterReadable: loaded(),
				rewritten: rewritten.source, text: article?.text }));
			`,
		],
		{ cwd: new URL("../../../..", import.meta.url).pathname, stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
	const result = JSON.parse(stdout);
	expect(result.startup).toEqual({ babel: false, readability: false });
	expect(result.afterEval).toEqual({ babel: true, readability: false });
	expect(result.afterReadable).toEqual({ babel: true, readability: true });
	expect(result.rewritten).toContain("__gjc_set_final_expr__");
	expect(result.text).toContain("Readable probe content.");
});
