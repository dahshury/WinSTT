import { create } from "zustand";
import {
	type ShortcutBindingId,
	shortcutBindingValue,
	useSettingsStore,
	useSettingsTabStore,
} from "@/entities/setting";

/** Every global binding the Shortcuts tab can edit (see `ShortcutBindingId`). */
export type ShortcutTargetId = ShortcutBindingId;

/** Settings-sidebar key of the tab that hosts every hotkey recorder. */
const SHORTCUTS_TAB = "shortcuts";

interface ShortcutRevealRequest {
	/** Bumped per request so re-asking for the same row re-runs the reveal. */
	nonce: number;
	target: ShortcutTargetId;
}

interface ShortcutRevealState {
	/** Drop the request once its anchor has scrolled + flashed. */
	consume: (nonce: number) => void;
	pending: ShortcutRevealRequest | null;
	/** Switch to the Shortcuts tab and ask `target`'s row to reveal itself. */
	reveal: (target: ShortcutTargetId) => void;
}

/**
 * One-shot "take me to this shortcut" hand-off between a hint chip on any
 * settings tab and the matching recorder row on the Shortcuts tab. Same-window
 * only: every hint lives inside the Settings window, so a store is enough (the
 * cross-window deep link in `settings-deep-link.ts` is for other webviews).
 */
export const useShortcutRevealStore = create<ShortcutRevealState>((set) => ({
	pending: null,
	reveal: (target) => {
		set((state) => ({
			pending: { target, nonce: (state.pending?.nonce ?? 0) + 1 },
		}));
		useSettingsTabStore.getState().setActiveTab(SHORTCUTS_TAB);
	},
	consume: (nonce) =>
		set((state) =>
			state.pending?.nonce === nonce ? { pending: null } : state,
		),
}));

/** The current accelerator string (`"Ctrl+Alt"`) bound to `target`, falling
 *  back to the binding's default when unset (shared with the Shortcuts tab). */
export function useShortcutBinding(target: ShortcutTargetId): string {
	return useSettingsStore((s) => shortcutBindingValue(s.settings, target));
}
