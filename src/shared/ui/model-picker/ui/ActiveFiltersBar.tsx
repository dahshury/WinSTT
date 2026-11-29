"use client";

import { AnimatePresence, domAnimation, LazyMotion, m } from "motion/react";
import { cn } from "@/shared/lib/cn";
import { springs } from "@/shared/lib/springs";
import { formatMaker } from "../lib/model-selector-utils";
import type { ModelVariant } from "../lib/model-variant-utils";
import {
	type FilterableParameter,
	formatProviderName,
	PARAMETER_INFO,
} from "../lib/openrouter-provider-utils";
import { ActiveFilterBadge } from "./ActiveFilterBadge";
import {
	getVariantLabel,
	hasActiveFilters,
} from "./active-filters-bar-helpers";
import { useTranslations } from "use-intl";

export interface ActiveFiltersBarProps {
	className?: string;
	onEndpointProviderSelect: (provider: string | null) => void;
	onMakerToggle: (maker: string) => void;
	onParametersChange?: (params: FilterableParameter[]) => void;
	onRemoveParameter: (param: FilterableParameter) => void;
	onVariantSelect: (variant: ModelVariant | "none" | null) => void;
	selectedEndpointProvider: string | null;
	selectedMakers: string[];
	selectedParameters: FilterableParameter[];
	selectedVariant: ModelVariant | "none" | null;
}

const FADE_TRANSITION = springs.moderate;
const FADE_EXIT = {
	opacity: 0,
	transition: springs.moderate.exit,
} as const;

function AnimatedBadge({
	children,
	id,
}: {
	children: React.ReactNode;
	id: string;
}) {
	return (
		<m.div
			animate={{ opacity: 1 }}
			exit={FADE_EXIT}
			initial={{ opacity: 0 }}
			key={id}
			transition={FADE_TRANSITION}
		>
			{children}
		</m.div>
	);
}

export function ActiveFiltersBar({
	selectedMakers,
	selectedVariant,
	selectedEndpointProvider,
	selectedParameters,
	onMakerToggle,
	onVariantSelect,
	onEndpointProviderSelect,
	onRemoveParameter,
	className,
}: ActiveFiltersBarProps) {
	const t = useTranslations("modelPicker");
	if (
		!hasActiveFilters(
			selectedMakers,
			selectedVariant,
			selectedEndpointProvider,
			selectedParameters,
		)
	) {
		return null;
	}

	return (
		<section
			aria-label={t("activeFilters")}
			className={cn(
				"flex flex-wrap items-center gap-1.5 border-border/60 border-b px-2 py-2",
				className,
			)}
			data-has-filters
			data-slot="active-filters-bar"
		>
			<LazyMotion features={domAnimation}>
				<AnimatePresence initial={false}>
					{selectedMakers.map((maker) => (
						<AnimatedBadge id={`maker-${maker}`} key={`maker-${maker}`}>
							<ActiveFilterBadge
								label={t("filterAuthor")}
								onRemove={() => onMakerToggle(maker)}
								value={formatMaker(maker)}
							/>
						</AnimatedBadge>
					))}
					{selectedVariant !== null && (
						<AnimatedBadge
							id={`variant-${selectedVariant}`}
							key={`variant-${selectedVariant}`}
						>
							<ActiveFilterBadge
								label={t("variant")}
								onRemove={() => onVariantSelect(null)}
								value={getVariantLabel(selectedVariant)}
							/>
						</AnimatedBadge>
					)}
					{selectedEndpointProvider !== null && (
						<AnimatedBadge
							id={`endpoint-${selectedEndpointProvider}`}
							key={`endpoint-${selectedEndpointProvider}`}
						>
							<ActiveFilterBadge
								label={t("filterProvider")}
								onRemove={() => onEndpointProviderSelect(null)}
								value={formatProviderName(selectedEndpointProvider)}
							/>
						</AnimatedBadge>
					)}
					{selectedParameters.map((param) => (
						<AnimatedBadge id={`param-${param}`} key={`param-${param}`}>
							<ActiveFilterBadge
								label={t("filterParam")}
								onRemove={() => onRemoveParameter(param)}
								value={PARAMETER_INFO[param].label}
							/>
						</AnimatedBadge>
					))}
				</AnimatePresence>
			</LazyMotion>
		</section>
	);
}
