import { Button } from "./components";
import { DESKTOP_THEMES, type DesktopThemeId, THEME_IDS, themeLabel } from "./themes";

export function ThemeOptions({
	label,
	theme,
	onChange,
}: {
	label: string;
	theme: DesktopThemeId;
	onChange: (id: DesktopThemeId) => void;
}) {
	return (
		<div
			className="theme-options"
			role="radiogroup"
			aria-label={label}
			onKeyDown={event => {
				const radios = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
				const index = THEME_IDS.indexOf(theme);
				const next =
					event.key === "Home"
						? 0
						: event.key === "End"
							? radios.length - 1
							: event.key === "ArrowRight" || event.key === "ArrowDown"
								? (index + 1) % radios.length
								: event.key === "ArrowLeft" || event.key === "ArrowUp"
									? (index - 1 + radios.length) % radios.length
									: -1;
				const target = radios[next];
				if (!target) return;
				event.preventDefault();
				target.focus();
				target.click();
			}}
		>
			{THEME_IDS.map(id => (
				<Button
					key={id}
					className="theme-option"
					role="radio"
					aria-checked={theme === id}
					tabIndex={theme === id ? 0 : -1}
					onClick={() => onChange(id)}
				>
					<span
						className="theme-swatch"
						aria-hidden="true"
						style={{
							background: `linear-gradient(135deg, ${DESKTOP_THEMES[id].accent} 0 55%, ${DESKTOP_THEMES[id].surface} 55% 100%)`,
						}}
					/>
					{themeLabel(id)}
				</Button>
			))}
		</div>
	);
}
