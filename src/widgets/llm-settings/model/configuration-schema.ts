import { z } from "zod";
import type { BuiltinPresetEntry } from "@/entities/llm-catalog";
import {
	INDEPENDENT_PRESETS,
	PRESET_LEVELS,
	STANDARD_PRESET_LEVELS,
	TONE_GROUP,
} from "@/entities/llm-catalog";
import type { SavedConfiguration } from "./configuration-types";

export type ConfigurationDropPlacement = "before" | "after";

const PRESET_KEYS = [...TONE_GROUP, ...INDEPENDENT_PRESETS] as const;

const presetKeySchema = z.enum(PRESET_KEYS);
const presetLevelSchema = z.enum(PRESET_LEVELS);
const standardPresetLevelSchema = z.enum(STANDARD_PRESET_LEVELS);
const thinkingEffortSchema = z.enum(["off", "low", "medium", "high"]);
const effortLevelSchema = z.enum(["low", "medium", "high"]);
const llmProviderSchema = z.enum([
	"ollama",
	"openrouter",
	"apple-intelligence",
]);

const KEYS_WITH_LEVELS = new Set<string>(["summarize", "concise"]);
const TONE_KEYS = new Set<string>(TONE_GROUP);

const builtinPresetEntrySchema = z
	.object({
		key: presetKeySchema,
		level: presetLevelSchema.optional(),
		targetLang: z.string().optional(),
	})
	.refine(
		(entry) => entry.level === undefined || KEYS_WITH_LEVELS.has(entry.key),
		{ path: ["level"] },
	)
	.refine((entry) => entry.level !== "caveman" || entry.key === "concise", {
		path: ["level"],
	})
	.refine(
		(entry) => entry.targetLang === undefined || entry.key === "translate",
		{ path: ["targetLang"] },
	);

const presetsSchema = z
	.array(builtinPresetEntrySchema)
	.refine(
		(entries) =>
			new Set(entries.map((entry) => entry.key)).size === entries.length,
	)
	.refine(
		(entries) =>
			entries.filter((entry) => TONE_KEYS.has(entry.key)).length <= 1,
	);

const customModifierSchema = z.object({
	enabled: z.boolean().default(false),
	id: z.string().trim().min(1),
	level: standardPresetLevelSchema.optional(),
	levelsEnabled: z.boolean().default(false),
	name: z.string().default(""),
	prompt: z.string().default(""),
});

const customModifiersSchema = z
	.array(customModifierSchema)
	.refine(
		(entries) =>
			new Set(entries.map((entry) => entry.id)).size === entries.length,
	);

export const llmConfigurationSchema = z.object({
	customModifiers: customModifiersSchema.default([]),
	enabled: z.boolean().default(false),
	maxOutputTokens: z
		.number()
		.int()
		.min(1)
		.max(200_000)
		.nullable()
		.default(null),
	model: z.string().default(""),
	openrouterFallbackModel: z.string().default(""),
	openrouterModel: z.string().default(""),
	presets: presetsSchema.default([{ key: "neutral" }]),
	provider: llmProviderSchema.default("ollama"),
	reasoningEffort: thinkingEffortSchema.default("medium"),
	thinkingEffort: thinkingEffortSchema.default("off"),
	verbosity: effortLevelSchema.default("medium"),
});

// Bumped when the persisted shape changes in a way future loads must migrate.
// Stamped onto every entry on save so an older build can recognise (and a newer
// build can migrate) what it's reading instead of guessing.
export const SAVED_CONFIGURATION_VERSION = 1;

// Validate and default the persisted shape at the localStorage boundary. Extra
// fields are ignored by zod and missing convenience fields receive the same
// defaults as a fresh LLM feature draft.
const savedConfigurationSchema = z.object({
	id: z.string().trim().min(1),
	name: z.string().trim().min(1),
	config: llmConfigurationSchema,
	// Optional so pre-versioning entries still parse; defaulted on the way in.
	version: z.number().int().optional().default(SAVED_CONFIGURATION_VERSION),
});

/** Result of parsing the persisted list. `repaired` is set when the raw value
 *  was unreadable or any entry had to be salvaged/dropped, so the caller
 *  rewrites storage to heal it (see `loadConfigurations`). */
interface ParsedConfigurations {
	configs: SavedConfiguration[];
	repaired: boolean;
}

/** Best-effort repair of one persisted entry that failed the strict parse:
 *  drop preset entries whose key is no longer known (schema evolution / a
 *  removed preset) and drop custom modifiers that can't be coerced, rather than
 *  discarding the whole named configuration over a single bad field. Returns
 *  null only when even the id/name shell is unusable. */
function salvageSavedConfiguration(entry: unknown): SavedConfiguration | null {
	if (typeof entry !== "object" || entry === null) {
		return null;
	}
	const record = { ...(entry as Record<string, unknown>) };
	const configValue = record["config"];
	const rawConfig: Record<string, unknown> =
		typeof configValue === "object" && configValue !== null
			? { ...(configValue as Record<string, unknown>) }
			: {};
	const rawPresets = rawConfig["presets"];
	if (Array.isArray(rawPresets)) {
		const seen = new Set<string>();
		let hasTone = false;
		const presets: BuiltinPresetEntry[] = [];
		for (const rawPreset of rawPresets) {
			const parsed = builtinPresetEntrySchema.safeParse(rawPreset);
			if (!parsed.success || seen.has(parsed.data.key)) {
				continue;
			}
			const isTone = TONE_KEYS.has(parsed.data.key);
			if (isTone && hasTone) {
				continue;
			}
			seen.add(parsed.data.key);
			hasTone ||= isTone;
			presets.push(parsed.data);
		}
		// A stack that lost its tone / every preset falls back to the neutral
		// default so the entry still renders instead of a tone-less config.
		rawConfig["presets"] = hasTone ? presets : [{ key: "neutral" }, ...presets];
	} else if (rawPresets !== undefined) {
		rawConfig["presets"] = [{ key: "neutral" }];
	}
	const rawModifiers = rawConfig["customModifiers"];
	if (Array.isArray(rawModifiers)) {
		const seen = new Set<string>();
		rawConfig["customModifiers"] = rawModifiers.flatMap((modifier) => {
			const parsed = customModifierSchema.safeParse(modifier);
			if (!parsed.success || seen.has(parsed.data.id)) {
				return [];
			}
			seen.add(parsed.data.id);
			return [parsed.data];
		});
	} else if (rawModifiers !== undefined) {
		rawConfig["customModifiers"] = [];
	}
	const result = savedConfigurationSchema.safeParse({
		...record,
		config: rawConfig,
	});
	return result.success ? result.data : null;
}

export function parseConfigArray(value: unknown): ParsedConfigurations {
	if (!Array.isArray(value)) {
		// A non-array root (object, string, …) is unusable but recoverable — signal
		// a repair so the caller rewrites clean, seeded storage.
		return { configs: [], repaired: value != null };
	}
	const configs: SavedConfiguration[] = [];
	const seenIds = new Set<string>();
	let repaired = false;
	for (const entry of value) {
		const strict = savedConfigurationSchema.safeParse(entry);
		if (strict.success && !seenIds.has(strict.data.id)) {
			seenIds.add(strict.data.id);
			configs.push(strict.data);
			continue;
		}
		const salvaged = salvageSavedConfiguration(entry);
		repaired = true;
		if (salvaged && !seenIds.has(salvaged.id)) {
			seenIds.add(salvaged.id);
			configs.push(salvaged);
			console.warn(
				"[llm-configurations] repaired a saved configuration entry with invalid fields",
			);
		} else {
			console.warn(
				"[llm-configurations] dropped an unrecoverable saved configuration entry",
			);
		}
	}
	return { configs, repaired };
}

export function parseSavedConfigurations(
	raw: string | null,
): ParsedConfigurations {
	if (!raw) {
		return { configs: [], repaired: false };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		// A single corrupt character used to throw here on EVERY launch (the outer
		// loadConfigurations catch swallowed it and returned []), permanently
		// blanking the list — built-ins included. Guard locally and flag a repair
		// so the bad key is rewritten and built-ins re-seed.
		console.warn(
			"[llm-configurations] dropping unparseable saved-configuration blob",
		);
		return { configs: [], repaired: true };
	}
	return parseConfigArray(parsed);
}

export function mergeSavedConfigurations(
	primary: readonly SavedConfiguration[],
	legacy: readonly SavedConfiguration[],
): SavedConfiguration[] {
	const seen = new Set<string>();
	const merged: SavedConfiguration[] = [];
	for (const config of [...primary, ...legacy]) {
		if (seen.has(config.id)) {
			continue;
		}
		seen.add(config.id);
		merged.push(config);
	}
	return merged;
}

export function reorderSavedConfigurations(
	configs: readonly SavedConfiguration[],
	id: string,
	targetId: string,
	placement: ConfigurationDropPlacement,
): SavedConfiguration[] {
	if (id === targetId) {
		return [...configs];
	}
	const source = configs.find((config) => config.id === id);
	if (!(source && configs.some((config) => config.id === targetId))) {
		return [...configs];
	}
	const withoutSource = configs.filter((config) => config.id !== id);
	const targetIndex = withoutSource.findIndex(
		(config) => config.id === targetId,
	);
	if (targetIndex < 0) {
		return [...configs];
	}
	const insertIndex = placement === "after" ? targetIndex + 1 : targetIndex;
	return [
		...withoutSource.slice(0, insertIndex),
		source,
		...withoutSource.slice(insertIndex),
	];
}
