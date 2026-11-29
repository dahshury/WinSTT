import type { BuiltinPresetEntry } from "@/entities/llm-catalog";
import {
	isStringArray,
	readPersistedSelectorState,
} from "@/shared/lib/persisted-selector-state";
import type { SavedConfiguration } from "./configuration-types";
import { cloneLlmConfiguration } from "./configuration-matching";

// Ids of the built-in configurations already seeded into a user's list. Tracked
// separately from the list itself so a built-in is seeded exactly ONCE: deleting
// it keeps it gone (the id stays recorded here), while a brand-new built-in
// shipped in a later app update — whose id is absent here — still gets seeded.
const SEEDED_BUILTINS_KEY = "winstt:llm-configurations-seeded-builtins";
// ── Shipped (built-in) configurations ─────────────────────────────────
// Curated presets that ship with the app and appear pre-configured on first
// load, so common dictation targets are usable without the user assembling a
// tone + modifier stack by hand. Each has a stable `builtin:` id (seeded once —
// see `SEEDED_BUILTINS_KEY`) and, like any saved configuration, can be applied,
// edited, renamed, or deleted afterwards.

/** A shipped configuration distinguished only by its tone + modifier stack.
 *  Provider/model are left at the neutral defaults on purpose: applying a
 *  configuration from the tone row never touches that half, and a shipped preset
 *  must not assume a model the user hasn't installed. Modifier entries follow the
 *  canonical `INDEPENDENT_PRESETS` order (summarize, concise, reorder,
 *  restructure, rewordForClarity, translate) after the leading tone. */
function builtinConfiguration(
	id: string,
	name: string,
	presets: BuiltinPresetEntry[],
): SavedConfiguration {
	return {
		id,
		name,
		config: {
			enabled: false,
			maxOutputTokens: null,
			model: "",
			openrouterFallbackModel: "",
			openrouterModel: "",
			provider: "ollama",
			reasoningEffort: "medium",
			thinkingEffort: "off",
			verbosity: "medium",
			presets,
			customModifiers: [],
		},
	};
}

/** Configurations shipped with the app, offered in every Configuration combobox
 *  once seeded. Append future presets here — each new id is seeded on the next
 *  load without disturbing configs the user already reordered or deleted. */
/**
 * The configuration every consumer is assigned out of the box (see the
 * `configurationId` defaults in the settings schema).
 *
 * It is deliberately the PLAINEST possible stack — the neutral tone and nothing
 * else, i.e. just the base cleanup pass. A feature must never be enableable
 * without a configuration (there would be no prompt to run), so there has to be
 * one that is always a safe answer, and "clean up the text and change nothing
 * else" is that answer.
 */
export const DEFAULT_CONFIGURATION_ID = "builtin:default";

export const BUILTIN_CONFIGURATIONS: readonly SavedConfiguration[] = [
	// The default assignment for every feature: the Polish base cleanup with no
	// tone restyling and no modifiers on top. Listed first so a fresh install
	// finds it at the head of the picker.
	builtinConfiguration(DEFAULT_CONFIGURATION_ID, "Default", [
		{ key: "neutral" },
	]),
	// Dictating a prompt to an AI assistant: the Polish base cleans the speech,
	// then Concise (high) + Reorder + Restructure + Reword for Clarity turn a
	// rambling spoken request into a tight, well-ordered, unambiguous prompt.
	builtinConfiguration("builtin:ai-prompt", "AI Prompt", [
		{ key: "neutral" },
		{ key: "concise", level: "high" },
		{ key: "reorder" },
		{ key: "restructure" },
		{ key: "rewordForClarity" },
	]),
	// Chatting with a person: a warm, conversational Friendly tone, trimmed of
	// filler and reworded to read naturally as a short message. No lists or
	// summarizing — a casual chat is neither bulleted nor content-dropped.
	builtinConfiguration("builtin:casual-chat", "Casual Chat", [
		{ key: "friendly" },
		{ key: "concise", level: "medium" },
		{ key: "rewordForClarity" },
	]),
	// A formal email: professional Formal wording, led by its purpose (Reorder),
	// action items broken into lists (Restructure), clean phrasing (Reword), and
	// filler trimmed (Concise). No summarize — an email must not drop content.
	builtinConfiguration("builtin:formal-email", "Formal Email", [
		{ key: "formal" },
		{ key: "concise", level: "medium" },
		{ key: "reorder" },
		{ key: "restructure" },
		{ key: "rewordForClarity" },
	]),
	// Note taking: condense the dictation to its key points (Summarize), group
	// them logically (Reorder), and shape them into bullet/numbered structure
	// (Restructure) — the essence of notes. Plain Polish tone, no restyling.
	builtinConfiguration("builtin:note-taking", "Note Taking", [
		{ key: "neutral" },
		{ key: "summarize", level: "medium" },
		{ key: "reorder" },
		{ key: "restructure" },
	]),
];

/** Legacy separate seeded-ids key, read once for migration into the unified
 *  combined blob (see `persistCombined`). */
export function loadLegacySeededBuiltinIds(): string[] {
	return readPersistedSelectorState(SEEDED_BUILTINS_KEY, isStringArray, []);
}

/** Append built-in configurations that have never been seeded into the loaded
 *  list. A built-in already recorded in `seededIds` is skipped even when it is no
 *  longer present (the user deleted it), so shipped presets are added exactly once
 *  and stay gone once removed. New built-ins are appended after the user's own
 *  entries to preserve their ordering. Pure — the caller persists the results. */
export function seedBuiltinConfigurations(
	loaded: readonly SavedConfiguration[],
	seededIds: ReadonlySet<string>,
	builtins: readonly SavedConfiguration[] = BUILTIN_CONFIGURATIONS,
): {
	changed: boolean;
	configurations: SavedConfiguration[];
	seededIds: string[];
} {
	const existingIds = new Set(loaded.map((c) => c.id));
	const nextSeeded = new Set(seededIds);
	const additions: SavedConfiguration[] = [];
	for (const builtin of builtins) {
		if (nextSeeded.has(builtin.id)) {
			continue;
		}
		nextSeeded.add(builtin.id);
		if (!existingIds.has(builtin.id)) {
			additions.push({
				...builtin,
				config: cloneLlmConfiguration(builtin.config),
			});
		}
	}
	return {
		changed: additions.length > 0 || nextSeeded.size !== seededIds.size,
		configurations:
			additions.length > 0 ? [...loaded, ...additions] : [...loaded],
		seededIds: [...nextSeeded],
	};
}
