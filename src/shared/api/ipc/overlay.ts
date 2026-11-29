import { commands, type OverlayHitRect } from "@/bindings";
import { unwrapResult } from "../native-boundary";

export type { OverlayHitRect };

export async function setOverlayHitRegions(
	rects: OverlayHitRect[],
): Promise<void> {
	unwrapResult(await commands.overlaySetHitRegions(rects));
}

export async function acknowledgeOverlayHideTransition(
	generation: string,
): Promise<void> {
	unwrapResult(await commands.overlayAckHideTransition(generation));
}
