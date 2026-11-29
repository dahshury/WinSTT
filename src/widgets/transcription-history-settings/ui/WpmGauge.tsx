import { Skeleton, useSkeletonReveal } from "@/shared/ui/skeleton";
import { formatWpm } from "../lib/word-stats";
import { useTranslations } from "use-intl";

interface WpmGaugeProps {
	/** Words-per-minute value; `0` (or less) renders an empty gauge with a dash. */
	value: number;
	/** Value that fills the arc completely. 160 wpm is a brisk dictation pace. */
	max?: number;
	/** Not computed yet: the empty track shimmers and a bar holds the value's
	 *  spot. Same viewBox, so the card keeps its exact height. */
	loading?: boolean;
}

// Semicircle from (12,56)→(100,56), radius 44, centered at (56,56). pathLength
// is normalized to 100 so the dash array is just the fill percentage.
const ARC = "M 12 56 A 44 44 0 0 1 100 56";

/**
 * A semicircular gauge for the "Overall WPM" hero card. The teal arc fills in
 * proportion to `value / max`; the value sits in the center. Purely
 * presentational — the surrounding card supplies the label.
 */
export function WpmGauge({ value, max = 160, loading = false }: WpmGaugeProps) {
	const t = useTranslations("history");
	const filled =
		loading || max <= 0 ? 0 : Math.max(0, Math.min(100, (value / max) * 100));
	const display = value > 0 ? formatWpm(value) : "—";
	const reveal = useSkeletonReveal(loading);

	return (
		// The wrapper is the gauge's box (same width cap the bare svg had); the
		// loading bar overlays the value's spot in viewBox-relative percentages.
		<div className="relative w-full max-w-[160px]">
			<svg
				aria-busy={loading || undefined}
				aria-label={loading ? undefined : t("wpmGaugeAria", { wpm: display })}
				className="block w-full"
				role="img"
				viewBox="0 0 112 64"
			>
				<path
					d={ARC}
					fill="none"
					strokeLinecap="round"
					strokeWidth={8}
					style={{ stroke: "var(--color-surface-5)" }}
				/>
				{loading ? null : (
					<g className={reveal}>
						<path
							d={ARC}
							fill="none"
							pathLength={100}
							strokeDasharray={`${filled} 100`}
							strokeLinecap="round"
							strokeWidth={8}
							style={{ stroke: "var(--color-activity)" }}
						/>
						<text
							className="font-mono font-semibold tabular-nums"
							style={{ fill: "var(--color-foreground)", fontSize: "22px" }}
							textAnchor="middle"
							x={56}
							y={50}
						>
							{display}
						</text>
					</g>
				)}
			</svg>
			{loading ? (
				// Cap-height box of the 22px value centred on x=56, baseline y=50.
				<Skeleton
					className="absolute rounded-[4px]"
					style={{ height: "25%", left: "34%", top: "54%", width: "32%" }}
				/>
			) : null}
		</div>
	);
}
