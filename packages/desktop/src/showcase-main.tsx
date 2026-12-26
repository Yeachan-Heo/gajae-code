import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import Showcase from "./Showcase";
import { applyTheme, readThemePreference } from "./themes";
import "./styles.css";

// The `?showcase` design harness entry. Only the Vite dev server serves it (see `vite.config.ts`),
// so the release bundle built from `index.html` never contains the harness.
applyTheme(readThemePreference());

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");
createRoot(root).render(
	<StrictMode>
		<Showcase />
	</StrictMode>,
);
