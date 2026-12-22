import { theme } from "../theme/theme";

export function modelCursor(): string {
	return theme.cursorOverride ?? (theme.getSymbolPreset() === "ascii" ? ">" : "›");
}
