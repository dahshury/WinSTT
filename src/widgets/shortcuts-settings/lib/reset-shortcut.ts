import { hotkeyResetBinding } from "@/shared/api/ipc-client";
import type { ShortcutTargetId } from "@/features/shortcut-reveal";

export type ShortcutBindingId = ShortcutTargetId;

/**
 * Ask the native shortcut registry to claim a binding's default before the
 * renderer mirrors that default into the WinSTT settings tree. The backend's
 * reset path is transactional: a collision leaves the previous binding armed.
 * `failureMessage` is the caller's localized text for an error the backend
 * returned without detail.
 */
export async function claimDefaultShortcutBinding(
	id: ShortcutBindingId,
	failureMessage: string,
): Promise<void> {
	const result = await hotkeyResetBinding(id).catch((error: unknown) => {
		throw new Error(String(error || failureMessage));
	});
	if (!result.success) {
		throw new Error(result.error ?? failureMessage);
	}
}
