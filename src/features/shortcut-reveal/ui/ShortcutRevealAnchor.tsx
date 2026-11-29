import { type ReactNode, useEffect, useRef, useState } from "react";
import {
	type ShortcutTargetId,
	useShortcutRevealStore,
} from "../model/shortcut-reveal-store";

/** How long the row keeps its highlight after being revealed. */
const HIGHLIGHT_MS = 2200;

interface ShortcutRevealAnchorProps {
	children: ReactNode;
	target: ShortcutTargetId;
}

/**
 * Wraps one recorder row on the Shortcuts tab. When a hint chip elsewhere asks
 * for this binding, the row scrolls to the middle of the settings viewport and
 * flashes an accent ring so the user lands right on the control to change.
 *
 * The scroll waits a frame: the Settings page resets its scroll offset to the
 * top in an effect on every tab switch, and that effect can run in the same
 * commit as (after) this one. Deferring past it keeps the reveal from being
 * undone.
 */
export function ShortcutRevealAnchor({
	children,
	target,
}: ShortcutRevealAnchorProps) {
	const ref = useRef<HTMLDivElement>(null);
	const pending = useShortcutRevealStore((s) => s.pending);
	const consume = useShortcutRevealStore((s) => s.consume);
	const [highlightKey, setHighlightKey] = useState<number | null>(null);
	const requestNonce = pending?.target === target ? pending.nonce : null;

	useEffect(() => {
		if (requestNonce === null) {
			return;
		}
		consume(requestNonce);
		const reducedMotion = window.matchMedia?.(
			"(prefers-reduced-motion: reduce)",
		).matches;
		const frame = window.requestAnimationFrame(() => {
			ref.current?.scrollIntoView({
				behavior: reducedMotion ? "instant" : "smooth",
				block: "center",
			});
			setHighlightKey(requestNonce);
		});
		return () => window.cancelAnimationFrame(frame);
	}, [consume, requestNonce]);

	useEffect(() => {
		if (highlightKey === null) {
			return;
		}
		const timer = window.setTimeout(() => setHighlightKey(null), HIGHLIGHT_MS);
		return () => window.clearTimeout(timer);
	}, [highlightKey]);

	return (
		<div
			className="relative isolate"
			data-shortcut-reveal-target={target}
			data-shortcut-revealed={highlightKey === null ? undefined : true}
			ref={ref}
		>
			{highlightKey === null ? null : (
				<span
					aria-hidden="true"
					className="shortcut-reveal-flash pointer-events-none absolute -inset-x-2 inset-y-1 rounded-lg"
					key={highlightKey}
				/>
			)}
			{children}
		</div>
	);
}
