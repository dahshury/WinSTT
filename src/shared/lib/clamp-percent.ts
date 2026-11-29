/** Clamp a percentage into `[0, 100]`; non-finite input (NaN / ±Infinity from a
 *  zero-total division or a missing progress value) renders as `0`. */
export function clampPercent(value: number): number {
	if (!Number.isFinite(value)) {
		return 0;
	}
	return Math.max(0, Math.min(100, value));
}
