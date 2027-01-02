import { ChevronDown } from "lucide-react";
import type { FocusEvent, KeyboardEvent, ReactNode } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

export interface SelectOption {
	value: string;
	label: string;
	description?: string;
}

/** Space kept between the menu and the trigger, and between the menu and the viewport edge. */
const MENU_GAP = 4;
const VIEWPORT_MARGIN = 8;
/** A long list scrolls inside the menu instead of covering most of the window. */
const MENU_MAX_VIEWPORT_SHARE = 0.4;

export interface SelectMenuPlacement {
	left: number;
	width: number;
	/** Exactly one of `top` (opens below) and `bottom` (opens above) is set, in viewport pixels. */
	top?: number;
	bottom?: number;
	maxHeight: number;
}

/**
 * Places the listbox in viewport coordinates. It opens below the trigger when its natural height
 * (capped at 40% of the window) fits there, above when only that side fits, and otherwise on the
 * roomier side with a height clamped to that side, so it never runs off-screen; horizontally it is
 * clamped inside the viewport margins. Opening above anchors the menu's bottom edge, so it stays
 * attached to the trigger whatever height the content settles at.
 */
export function placeSelectMenu(
	trigger: { top: number; bottom: number; left: number },
	menu: { width: number; height: number },
	viewport: { width: number; height: number },
): SelectMenuPlacement {
	const width = Math.max(0, Math.min(menu.width, viewport.width - 2 * VIEWPORT_MARGIN));
	const left = Math.max(VIEWPORT_MARGIN, Math.min(trigger.left, viewport.width - VIEWPORT_MARGIN - width));
	const cap = Math.floor(viewport.height * MENU_MAX_VIEWPORT_SHARE);
	const wanted = Math.min(menu.height, cap);
	const below = Math.max(0, viewport.height - trigger.bottom - MENU_GAP - VIEWPORT_MARGIN);
	const above = Math.max(0, trigger.top - MENU_GAP - VIEWPORT_MARGIN);
	const openBelow = below >= wanted || (above < wanted && below >= above);
	const maxHeight = Math.min(cap, openBelow ? below : above);
	return openBelow
		? { left, width, top: trigger.bottom + MENU_GAP, maxHeight }
		: { left, width, bottom: viewport.height - trigger.top + MENU_GAP, maxHeight };
}

/**
 * The app's single dropdown. The settings panels used native `<select>` elements, which
 * rendered a macOS menu that matched neither the surface styling nor the keyboard model of
 * the composer's reasoning control, so every choice list now goes through this control.
 */
export function Select({
	value,
	options,
	onChange,
	disabled,
	ariaLabel,
	ariaLabelledby,
	title,
	icon,
	triggerClassName = "",
	placeholder,
}: {
	value: string;
	options: SelectOption[];
	onChange: (value: string) => void;
	disabled?: boolean;
	/** Announced for the control when no visible label names it. */
	ariaLabel: string;
	/** Ids of the caller's visible label nodes; these win over ariaLabel. */
	ariaLabelledby?: string;
	title?: string;
	icon?: ReactNode;
	triggerClassName?: string;
	/** Shown when no option matches the value, so an unset choice is not an empty trigger. */
	placeholder?: string;
}) {
	const [open, setOpen] = useState(false);
	const control = useRef<HTMLDivElement>(null);
	const menu = useRef<HTMLUListElement>(null);
	/** A press while the menu is open closes it on pointerdown; the click that follows must not
	 * reopen it, in either order the host may dispatch those events. */
	const closedByPress = useRef(false);
	const current = options.find(option => option.value === value);
	const shown = current?.label ?? placeholder ?? value;

	// Menus inside a scrolling pane are clipped by it, so they are fixed to the trigger in viewport
	// coordinates and re-measured before paint on open and on every scroll or resize. The menu's
	// natural size is read with the previous clamp cleared, then the placement is written directly
	// so a scroll never re-renders the options.
	const positionMenu = (): boolean => {
		const trigger = control.current?.getBoundingClientRect();
		const listbox = menu.current;
		if (!trigger || !listbox || trigger.bottom < 0 || trigger.top > window.innerHeight) return false;
		const style = listbox.style;
		style.maxHeight = "";
		style.minWidth = "";
		style.width = `${trigger.width}px`;
		const placement = placeSelectMenu(
			trigger,
			{ width: listbox.offsetWidth, height: listbox.scrollHeight + listbox.offsetHeight - listbox.clientHeight },
			{ width: window.innerWidth, height: window.innerHeight },
		);
		style.left = `${placement.left}px`;
		style.width = `${placement.width}px`;
		style.minWidth = "0";
		style.top = placement.top === undefined ? "auto" : `${placement.top}px`;
		style.bottom = placement.bottom === undefined ? "auto" : `${placement.bottom}px`;
		style.maxHeight = `${placement.maxHeight}px`;
		return true;
	};
	const openMenu = () => setOpen(true);
	useEffect(() => {
		if (disabled) setOpen(false);
	}, [disabled]);
	useLayoutEffect(() => {
		if (!open) return;
		if (!positionMenu()) setOpen(false);
	});
	useEffect(() => {
		if (!open) return;
		const listener = (event: PointerEvent) => {
			if (event.target instanceof Node && control.current?.contains(event.target)) return;
			setOpen(false);
		};
		const reposition = (event: Event) => {
			// Scrolling the option list itself moves nothing.
			if (event.target === menu.current) return;
			if (!positionMenu()) setOpen(false);
		};
		document.addEventListener("pointerdown", listener);
		window.addEventListener("resize", reposition);
		window.addEventListener("scroll", reposition, true);
		return () => {
			document.removeEventListener("pointerdown", listener);
			window.removeEventListener("resize", reposition);
			window.removeEventListener("scroll", reposition, true);
		};
	}, [open]);
	useEffect(() => {
		if (!open) return;
		const listbox = menu.current;
		const selected = listbox?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]');
		(selected ?? listbox?.querySelector<HTMLButtonElement>('[role="option"]:not(:disabled)'))?.focus();
	}, [open]);

	function focusTrigger() {
		control.current?.querySelector<HTMLButtonElement>(".select-trigger")?.focus();
	}
	// React reports focusout here, so focus moving between the trigger and an option stays
	// inside the control and must not close the menu; only a real departure does.
	function handleBlur(event: FocusEvent<HTMLDivElement>) {
		const next = event.relatedTarget;
		if (next instanceof Node && control.current?.contains(next)) return;
		setOpen(false);
	}
	function handleMenuKeyDown(event: KeyboardEvent<HTMLUListElement>) {
		if (event.key === "Escape" || event.key === "Tab") {
			// Let Tab bubble to the modal trap and traverse natively from the trigger.
			if (event.key === "Escape") event.preventDefault();
			setOpen(false);
			focusTrigger();
			return;
		}
		const buttons = [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)') ?? [])];
		const active = document.activeElement;
		const index = active instanceof HTMLButtonElement ? buttons.indexOf(active) : -1;
		if (event.key === "Enter" || event.key === " ") {
			if (index < 0) return;
			event.preventDefault();
			buttons[index].click();
			return;
		}
		if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || buttons.length === 0) return;
		event.preventDefault();
		const next =
			event.key === "Home"
				? 0
				: event.key === "End"
					? buttons.length - 1
					: Math.max(
							0,
							Math.min(
								buttons.length - 1,
								(index < 0 && event.key === "ArrowDown" ? -1 : Math.max(index, 0)) +
									(event.key === "ArrowDown" ? 1 : -1),
							),
						);
		buttons[next]?.focus();
	}

	return (
		<div className="select-control" ref={control} onBlur={handleBlur}>
			<button
				type="button"
				className={`button select-trigger ${triggerClassName}`.trim()}
				aria-haspopup="listbox"
				aria-expanded={open}
				aria-label={ariaLabel}
				aria-labelledby={ariaLabelledby}
				title={title}
				disabled={disabled}
				onPointerDown={() => {
					// Every press re-records the state, so a press that never produced a click (drag
					// away, context menu) cannot swallow the next one.
					closedByPress.current = open;
					if (open) setOpen(false);
				}}
				onClick={() => {
					if (closedByPress.current) {
						closedByPress.current = false;
						setOpen(false);
						return;
					}
					if (open) setOpen(false);
					else openMenu();
				}}
				onKeyDown={event => {
					if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
					event.preventDefault();
					if (!open) openMenu();
				}}
			>
				{icon}
				<span>{shown}</span>
				<ChevronDown size={13} aria-hidden="true" />
			</button>
			{open && (
				<ul ref={menu} className="select-menu" role="listbox" aria-label={ariaLabel} onKeyDown={handleMenuKeyDown}>
					{options.map(option => (
						<li role="presentation" key={option.value}>
							<button
								type="button"
								className="button select-option"
								role="option"
								tabIndex={-1}
								aria-selected={option.value === value}
								title={option.description}
								onClick={() => {
									setOpen(false);
									onChange(option.value);
									focusTrigger();
								}}
							>
								{option.label}
								{option.description && <small>{option.description}</small>}
							</button>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
