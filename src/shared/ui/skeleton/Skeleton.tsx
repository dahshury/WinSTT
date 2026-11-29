import { type CSSProperties, type ReactNode, useState } from "react";
import { cn } from "@/shared/lib/cn";

/**
 * Loading placeholders that hold the EXACT footprint of the content they stand
 * in for, so the swap to real data never shifts layout. Styling lives in
 * `globals.css` (`.skeleton*`): a translucent foreground wash lit by one
 * viewport-wide sweep, neutral on every surface level.
 */

/** A block placeholder — give it the real element's size/shape classes. */
export function Skeleton({
	className,
	style,
}: {
	className?: string;
	style?: CSSProperties;
}) {
	return (
		<span
			aria-hidden="true"
			className={cn("skeleton block rounded-md", className)}
			style={style}
		/>
	);
}

/**
 * True once `loading` has been seen during this mount — i.e. the content now
 * rendering REPLACED a skeleton (and should settle in), as opposed to a warm
 * render that had its data from the first frame (and must not animate).
 */
function useReplacedSkeleton(loading: boolean): boolean {
	const [sawLoading, setSawLoading] = useState(loading);
	if (loading && !sawLoading) {
		setSawLoading(true);
	}
	return sawLoading && !loading;
}

/** `skeleton-reveal` when the content replaced a skeleton, else nothing. */
export function useSkeletonReveal(loading: boolean): string | undefined {
	return useReplacedSkeleton(loading) ? "skeleton-reveal" : undefined;
}

/**
 * A bar sitting in one line box of the surrounding typography — put it where
 * the text would go, inside the same styled element, and it occupies exactly
 * the height that text will.
 */
export function SkeletonLine({ width }: { width: string }) {
	return (
		<span aria-hidden="true" className="skeleton-text" style={{ width }}>
			<span className="skeleton" />
			&nbsp;
		</span>
	);
}

/**
 * Inline text stand-in. While `loading`, renders a {@link SkeletonLine}; once
 * loaded, renders `children` — fading them in only if a bar was actually shown.
 */
export function SkeletonText({
	children,
	loading,
	width,
}: {
	children: ReactNode;
	loading: boolean;
	/** Bar width — any CSS length (`"3.5rem"`, `"60%"`, `"4ch"`). */
	width: string;
}) {
	const reveal = useSkeletonReveal(loading);
	if (loading) {
		return <SkeletonLine width={width} />;
	}
	return reveal ? <span className={reveal}>{children}</span> : children;
}
