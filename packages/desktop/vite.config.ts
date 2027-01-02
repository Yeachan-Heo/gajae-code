import { defineConfig } from "vite";

const APP_ENTRY = "/src/main.tsx";
const SHOWCASE_ENTRY = "/src/showcase-main.tsx";

export default defineConfig({
	plugins: [
		{
			// `?showcase` swaps the page entry for the design harness on the dev server only; a build
			// has no such hook, so the release bundle reaches only the app from `index.html`.
			name: "desktop-showcase-entry",
			apply: "serve",
			transformIndexHtml: {
				order: "pre",
				handler(html, { originalUrl }) {
					if (!new URL(originalUrl ?? "/", "http://localhost").searchParams.has("showcase")) return html;
					if (!html.includes(APP_ENTRY)) throw new Error(`index.html no longer loads ${APP_ENTRY}`);
					return html.replace(APP_ENTRY, SHOWCASE_ENTRY);
				},
			},
		},
	],
});
