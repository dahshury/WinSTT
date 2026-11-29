import { describe, expect, test } from "bun:test";
import { clampPercent } from "./clamp-percent";

describe("clampPercent", () => {
	test("keeps in-range values and clamps the ends", () => {
		expect(clampPercent(42.5)).toBe(42.5);
		expect(clampPercent(-3)).toBe(0);
		expect(clampPercent(140)).toBe(100);
	});

	test("non-finite input renders as 0", () => {
		expect(clampPercent(Number.NaN)).toBe(0);
		expect(clampPercent(Number.POSITIVE_INFINITY)).toBe(0);
	});
});
