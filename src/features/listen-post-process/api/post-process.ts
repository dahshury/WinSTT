import { historyPostProcess } from "@/shared/api/ipc-client";

/**
 * Run the configured post-processing LLM over a history entry's raw
 * transcript with the given instructions. The backend stores the result as
 * the entry's processed text (overwriting a previous run) and broadcasts the
 * standard history-updated events, so stores refresh themselves; the resolved
 * value is only needed for dialog feedback. Throws with the backend's message
 * on failure — callers surface it inline.
 */
export async function postProcessHistoryEntry(
	id: number,
	instructions: string,
): Promise<string> {
	try {
		return await historyPostProcess(id, instructions);
	} catch (error) {
		throw error instanceof Error ? error : new Error(String(error));
	}
}
