import { displaySecretValue } from "@/shared/config/settings-schema";
import type { PresetCarrier } from "../lib/llm-settings-panel-helpers";
import type {
	LlmConfiguration,
	SavedConfiguration,
} from "./configuration-types";

/** Deep-ish clone so editing a draft (or applying a config) never mutates a
 *  stored configuration or the live settings snapshot it was seeded from.
 *  Arrays of plain entry objects are copied one level deep — entries are flat. */
export function cloneLlmConfiguration(
	config: LlmConfiguration,
): LlmConfiguration {
	return {
		...config,
		presets: config.presets.map((p) => ({ ...p })),
		customModifiers: config.customModifiers.map((m) => ({ ...m })),
	};
}

// ── Tone + modifiers matching ─────────────────────────────────────────
// The tone-row combobox controls only the tone + modifiers half of a config,
// so it reflects a saved configuration as "selected" iff the section's live
// tone + modifiers (every detail — levels, target language, custom-modifier
// prompts and enabled flags) match exactly. Provider/model is intentionally
// NOT compared: applying a config from the tone row never touches it.

// Presets/modifiers are matched as SETS, not sequences: toggling a modifier off
// then on reorders the stored array but is a no-net-change, so the signature is
// sorted by a stable key (preset key / modifier id) before stringify. Otherwise
// that reorder would falsely read as "modified". Sorting is signature-only; the
// stored arrays keep their display order.
function normalizeCarrier(carrier: PresetCarrier) {
	return {
		presets: carrier.presets
			.map((p) => ({
				key: p.key,
				level: p.level ?? null,
				targetLang: p.targetLang ?? null,
			}))
			.sort((a, b) => a.key.localeCompare(b.key)),
		customModifiers: carrier.customModifiers
			.map((m) => ({
				id: m.id,
				name: m.name,
				prompt: m.prompt,
				enabled: m.enabled,
				levelsEnabled: m.levelsEnabled,
				level: m.level ?? null,
			}))
			.sort((a, b) => a.id.localeCompare(b.id)),
	};
}

function carrierSignature(carrier: PresetCarrier): string {
	return JSON.stringify(normalizeCarrier(carrier));
}

/** The id of the saved configuration whose tone + modifiers exactly match the
 *  given live carrier, or "" when none does (the user has diverged from / never
 *  applied a saved configuration). `LlmConfiguration` is structurally a
 *  `PresetCarrier`, so a config is compared directly. */
export function matchConfigurationId(
	carrier: PresetCarrier,
	configs: readonly SavedConfiguration[],
): string {
	const sig = carrierSignature(carrier);
	return configs.find((c) => carrierSignature(c.config) === sig)?.id ?? "";
}

function normalizeConfiguration(config: LlmConfiguration) {
	return {
		...normalizeCarrier(config),
		maxOutputTokens: config.maxOutputTokens,
		model: config.model,
		openrouterFallbackModel: config.openrouterFallbackModel,
		openrouterModel: config.openrouterModel,
		provider: config.provider,
		reasoningEffort: config.reasoningEffort,
		thinkingEffort: config.thinkingEffort,
		verbosity: config.verbosity,
	};
}

function configurationSignature(config: LlmConfiguration): string {
	return JSON.stringify(normalizeConfiguration(config));
}

/** Full post-processing profile match. Unlike `matchConfigurationId`, this
 * compares provider/model and request-tuning fields too. `enabled` is excluded:
 * the profile picker/hotkey swaps profile content, while the visible toggle
 * remains the single on/off control. */
export function matchFullConfigurationId(
	config: LlmConfiguration,
	configs: readonly SavedConfiguration[],
): string {
	const sig = configurationSignature(config);
	return (
		configs.find((c) => configurationSignature(c.config) === sig)?.id ?? ""
	);
}

export function matchPostProcessingProfileId(
	config: LlmConfiguration,
	configs: readonly SavedConfiguration[],
): string {
	return (
		matchFullConfigurationId(config, configs) ||
		matchConfigurationId(config, configs)
	);
}

/** True when two configurations are equivalent for post-processing (same
 *  provider/model, tone, modifiers and request-tuning). `enabled` is excluded —
 *  the visible toggle owns on/off, not profile content. Drives the "modified"
 *  (dirty) state that reveals the save/reset actions on the active preset. */
export function configurationsEqual(
	a: LlmConfiguration,
	b: LlmConfiguration,
): boolean {
	return configurationSignature(a) === configurationSignature(b);
}

/** Coerce a config's provider back to local when it targets a cloud provider
 *  whose API key is absent. A saved preset can point at OpenRouter (e.g. it was
 *  created while a key was installed, since removed); applying it verbatim would
 *  strand the feature on an unusable provider with no key-entry affordance at the
 *  call site. Only the provider is swapped to `ollama` — tone/modifiers and the
 *  stored model fields are kept, so re-adding the key and re-applying restores the
 *  cloud target. Ollama and Apple Intelligence are local and always available. */
export function withAvailableLlmProvider(
	config: LlmConfiguration,
	openrouterApiKey: string,
): LlmConfiguration {
	if (
		config.provider === "openrouter" &&
		displaySecretValue(openrouterApiKey).trim() === ""
	) {
		return { ...config, provider: "ollama" };
	}
	return config;
}

export function postProcessingPatchFromConfiguration(
	config: LlmConfiguration,
): Partial<LlmConfiguration> {
	const clone = cloneLlmConfiguration(config);
	const { enabled: _enabled, ...patch } = clone;
	return patch;
}
