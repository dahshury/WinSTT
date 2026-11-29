"use client";

import { cn } from "@/shared/lib/cn";

export const OLLAMA_DOWNLOADING_CARD_CLASSES = cn(
	"border-accent/45 bg-[linear-gradient(135deg,var(--color-surface-4)_0%,var(--color-accent-card-wash)_46%,var(--color-surface-2)_100%)] shadow-glass-trigger-raised ring-1 ring-accent/20",
	"hover:border-accent/60 hover:bg-[linear-gradient(135deg,var(--color-surface-5)_0%,var(--color-accent-card-wash-strong)_46%,var(--color-surface-3)_100%)]",
	"data-[highlighted]:border-accent/60 data-[highlighted]:bg-[linear-gradient(135deg,var(--color-surface-5)_0%,var(--color-accent-card-wash-strong)_46%,var(--color-surface-3)_100%)]",
	"before:pointer-events-none before:absolute before:inset-x-3 before:top-0 before:h-px before:bg-gradient-to-r before:from-transparent before:via-accent/70 before:to-transparent before:content-[''] before:animate-[hairline-pulse_1.8s_ease-in-out_infinite]",
);
