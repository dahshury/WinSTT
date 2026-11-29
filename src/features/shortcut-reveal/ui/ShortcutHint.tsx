import { ArrowUp01Icon, Settings02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { cn } from "@/shared/lib/cn";
import { formatKeyName } from "@/shared/lib/format-key-name";
import { Button } from "@/shared/ui/button";
import { Tooltip } from "@/shared/ui/tooltip";
import {
	type ShortcutTargetId,
	useShortcutBinding,
	useShortcutRevealStore,
} from "../model/shortcut-reveal-store";

// Decorative, aria-hidden separator glyph between keycaps — not translatable copy.
const PLUS_GLYPH = "＋";
// Spoken form of the ↑ keycap for the accessible label.
const ARROW_UP_LABEL = "↑";

/** Secondary keys a hint can append after the binding (e.g. hotkey + ↑). */
export type ShortcutHintExtraKey = "ArrowUp";

interface ShortcutHintProps {
	className?: string;
	/** What pressing the combo does — shown as the keycaps' tooltip. */
	description?: string;
	/** Key pressed WHILE the binding is held (the mode-cycle gesture). */
	extraKey?: ShortcutHintExtraKey;
	target: ShortcutTargetId;
}

function Keycap({ children }: { children: ReactNode }) {
	return (
		<span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[5px] bg-foreground/[0.06] px-1 font-mono text-[10px] text-foreground-secondary normal-case leading-none tracking-normal ring-1 ring-divider">
			{children}
		</span>
	);
}

function Plus() {
	return (
		<span aria-hidden="true" className="text-[8px] text-foreground-dim">
			{PLUS_GLYPH}
		</span>
	);
}

/**
 * Inline "this has a shortcut" chip: the binding's live keycaps plus a small
 * gear that jumps to the Shortcuts tab, scrolls the matching recorder row to
 * the middle of the page and flashes it, so the user can rebind it right away.
 *
 * Reads the binding from the settings store, so rebinding on the Shortcuts tab
 * re-labels every hint at once. An unset binding shows "Not set" — the gear is
 * then the way to assign one.
 */
export function ShortcutHint({
	className,
	description,
	extraKey,
	target,
}: ShortcutHintProps) {
	const t = useTranslations("hotkey");
	const binding = useShortcutBinding(target);
	const reveal = useShortcutRevealStore((s) => s.reveal);
	const keys = binding
		.split("+")
		.filter(Boolean)
		.map((key) => formatKeyName(key));
	const spoken = keys.length > 0 ? keys.join(" + ") : t("shortcutUnset");
	const accessibleKeys =
		keys.length > 0 && extraKey === "ArrowUp"
			? `${spoken} + ${ARROW_UP_LABEL}`
			: spoken;

	const keycaps = (
		<kbd
			aria-label={
				description ? `${description}: ${accessibleKeys}` : accessibleKeys
			}
			className="inline-flex items-center gap-0.5 bg-transparent font-sans"
			data-shortcut-hint={target}
		>
			{keys.length > 0 ? (
				<>
					{keys.map((key, i) => (
						// A combo never repeats a key, so the label is a stable key.
						<span className="inline-flex items-center gap-0.5" key={key}>
							{i > 0 ? <Plus /> : null}
							<Keycap>{key}</Keycap>
						</span>
					))}
					{extraKey === "ArrowUp" ? (
						<>
							<Plus />
							<Keycap>
								<HugeiconsIcon
									aria-hidden="true"
									icon={ArrowUp01Icon}
									size={10}
									strokeWidth={2.5}
								/>
							</Keycap>
						</>
					) : null}
				</>
			) : (
				<span className="text-[10px] text-foreground-dim normal-case tracking-normal">
					{t("shortcutUnset")}
				</span>
			)}
		</kbd>
	);

	return (
		<span className={cn("inline-flex items-center gap-1", className)}>
			{description ? (
				<Tooltip content={description}>
					<span className="inline-flex cursor-help">{keycaps}</span>
				</Tooltip>
			) : (
				keycaps
			)}
			<Tooltip content={t("configureShortcut")}>
				<Button
					aria-label={t("configureShortcut")}
					className="rounded-full bg-transparent p-0.5 text-foreground-muted transition-colors hover:text-foreground"
					onClick={() => reveal(target)}
				>
					<HugeiconsIcon aria-hidden="true" icon={Settings02Icon} size={12} />
				</Button>
			</Tooltip>
		</span>
	);
}
