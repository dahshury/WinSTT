import { hasTauriRuntime } from "@/shared/lib/tauri-runtime";
import { wireDragDrop } from "./adapter/drag-drop";
import { onCast } from "./native-boundary";
import { NATIVE_EVENTS } from "./native-events";

export interface AppProfileActivePayload {
	ruleId: string;
	configurationId: string;
	configurationName: string;
	appExe: string;
}

let initialized = false;

/** Initialize native side-effects shared by every renderer window. */
export function initializeNativeRuntime(): void {
	if (initialized || !hasTauriRuntime()) {
		return;
	}
	initialized = true;
	void wireDragDrop();
}

export function listenForAppProfileActive(
	handler: (payload: AppProfileActivePayload) => void,
): () => void {
	return onCast(NATIVE_EVENTS.LLM_APP_PROFILE_ACTIVE, handler);
}
