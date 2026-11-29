import {
	AiMagicIcon,
	DashboardSpeed02Icon,
	TextFontIcon,
} from "@hugeicons/core-free-icons";
import type { IconSvgElement } from "@hugeicons/react";
import { HugeiconsIcon } from "@hugeicons/react";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { cn } from "@/shared/lib/cn";
import { surfaceBg, useSurface } from "@/shared/lib/surface";
import {
	Skeleton,
	SkeletonText,
	useSkeletonReveal,
} from "@/shared/ui/skeleton";
import { type AggregateStats, formatDurationMs } from "../lib/word-stats";
import { Sparkline } from "./Sparkline";
import { WpmGauge } from "./WpmGauge";

interface HistoryHeroProps {
	stats: AggregateStats;
	/** Recent daily word totals (oldest → newest) for the total-words sparkline. */
	dailyWords: number[];
	/** Stats still computing: the cards render their real chrome and labels,
	 *  and every number shows a same-height placeholder bar instead. */
	loading?: boolean;
	/** The history itself isn't hydrated yet, so the sparkline's data is
	 *  unknown too (otherwise it's drawn even while the stats compute). */
	trendLoading?: boolean;
}

interface HeroCardProps {
	icon: IconSvgElement;
	label: string;
	children: ReactNode;
}

/**
 * Shared chrome for a hero card: a neutral surface lifted one step above the
 * section with the icon chip lifted one step further, matching {@link StatTile}
 * so the hero row and the compact tile rows share one visual language.
 */
function HeroCard({ icon, label, children }: HeroCardProps) {
	const substrate = useSurface();
	const cardBg = surfaceBg(Math.min(substrate + 1, 8));
	const chipBg = surfaceBg(Math.min(substrate + 2, 8));

	return (
		<div
			className={`flex flex-col gap-2.5 overflow-hidden rounded-lg border border-divider ${cardBg} p-3 shadow-surface-2`}
		>
			<div className="flex items-center gap-2">
				<div
					className={`flex size-[22px] shrink-0 items-center justify-center rounded-md ring-1 ring-inset ring-divider ${chipBg}`}
				>
					<HugeiconsIcon
						aria-hidden
						className="text-foreground-muted"
						icon={icon}
						size={12}
						strokeWidth={1.75}
					/>
				</div>
				<div className="line-clamp-1 min-w-0 font-mono text-[9.5px] text-foreground-muted uppercase leading-[1.25] tracking-[0.08em]">
					{label}
				</div>
			</div>
			{children}
		</div>
	);
}

function MiniRow({
	label,
	loading,
	value,
}: {
	label: string;
	loading: boolean;
	value: string;
}) {
	return (
		<div className="flex items-center justify-between gap-2 text-xs-tight">
			<span className="min-w-0 truncate text-foreground-muted">{label}</span>
			<span className="shrink-0 font-mono text-foreground-secondary tabular-nums">
				<SkeletonText loading={loading} width="2.75rem">
					{value}
				</SkeletonText>
			</span>
		</div>
	);
}

const BIG_VALUE =
	"font-mono font-semibold text-[26px] text-foreground tabular-nums leading-none tracking-tight";

/**
 * The History dashboard hero: a words-per-minute gauge, an AI-impact card, and
 * a total-words card with a recent-trend sparkline. Together these surface the
 * seven headline numbers the old "Overall Stats" + "AI Impact" tile rows showed,
 * but with room to breathe and a visual focal point.
 */
export function HistoryHero({
	stats,
	dailyWords,
	loading = false,
	trendLoading = false,
}: HistoryHeroProps) {
	const t = useTranslations("history");
	const trendReveal = useSkeletonReveal(trendLoading);

	return (
		<div className="grid grid-cols-3 gap-2">
			<HeroCard icon={DashboardSpeed02Icon} label={t("summaryOverallWpm")}>
				<div className="flex flex-1 items-center justify-center pt-1">
					<WpmGauge loading={loading} value={stats.wpm} />
				</div>
			</HeroCard>

			<HeroCard icon={AiMagicIcon} label={t("impactTitle")}>
				<div>
					<div className={BIG_VALUE}>
						<SkeletonText loading={loading} width="3.5rem">
							{stats.aiFixes.toLocaleString()}
						</SkeletonText>
					</div>
					<div className="mt-1 text-foreground-secondary text-xs-tight">
						{t("impactAiFixes")}
					</div>
				</div>
				<div className="mt-auto flex flex-col gap-1.5 border-divider border-t pt-2.5">
					<MiniRow
						label={t("impactWordsCorrected")}
						loading={loading}
						value={stats.wordsCorrected.toLocaleString()}
					/>
					<MiniRow
						label={t("impactDictionaryFixes")}
						loading={loading}
						value={stats.dictionaryFixes.toLocaleString()}
					/>
				</div>
			</HeroCard>

			<HeroCard icon={TextFontIcon} label={t("summaryTotalWords")}>
				<div>
					<div className={BIG_VALUE}>
						<SkeletonText loading={loading} width="5rem">
							{stats.totalWords.toLocaleString()}
						</SkeletonText>
					</div>
				</div>
				{trendLoading ? (
					<Skeleton className="mt-auto h-7 w-full" />
				) : (
					<Sparkline
						className={cn("mt-auto h-7 w-full", trendReveal)}
						values={dailyWords}
					/>
				)}
				<div className="flex flex-col gap-1.5">
					<MiniRow
						label={t("summaryTotalEntries")}
						loading={loading}
						value={stats.count.toLocaleString()}
					/>
					<MiniRow
						label={t("summarySpeakingTime")}
						loading={loading}
						value={formatDurationMs(stats.totalDurationMs)}
					/>
				</div>
			</HeroCard>
		</div>
	);
}
