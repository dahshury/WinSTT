import type { AppSettingsOutput } from "@/shared/config/settings-schema";
import { DEFAULT_SETTINGS } from "./setting";

/**
 * Every global binding the Shortcuts tab can edit. The ids match the native
 * shortcut registry's binding ids (`commands.hotkeyChangeBinding` / `hotkeyResetBinding`),
 * so a hint, its reveal anchor, and the recorder all name a binding the same
 * way.
 */
export type ShortcutBindingId =
	| "post_processing_profile_swap"
	| "read_aloud"
	| "repaste"
	| "transcribe"
	| "transforms";

/** Settings shape as read through the store (sections may be absent in tests /
 *  partially hydrated state, hence the optional chaining below). */
type SettingsLike = Partial<AppSettingsOutput> | undefined;

/**
 * The single binding → settings-value map. Returns the accelerator string
 * (`"LCtrl+LMeta"`) bound to `id`; an unset field falls back to the schema
 * default so every surface (hint chips, the Shortcuts tab) shows the same key.
 */
export function shortcutBindingValue(
	settings: SettingsLike,
	id: ShortcutBindingId,
): string {
	switch (id) {
		case "transcribe":
			return (
				settings?.hotkey?.pushToTalkKey ?? DEFAULT_SETTINGS.hotkey.pushToTalkKey
			);
		case "repaste":
			return (
				settings?.general?.repasteHotkey ??
				DEFAULT_SETTINGS.general.repasteHotkey
			);
		case "read_aloud":
			return settings?.tts?.hotkey ?? DEFAULT_SETTINGS.tts.hotkey;
		case "transforms":
			return (
				settings?.llm?.transforms?.hotkey ??
				DEFAULT_SETTINGS.llm.transforms.hotkey
			);
		case "post_processing_profile_swap":
			return (
				settings?.llm?.profileSwapHotkey ??
				DEFAULT_SETTINGS.llm.profileSwapHotkey
			);
		default:
			return "";
	}
}
