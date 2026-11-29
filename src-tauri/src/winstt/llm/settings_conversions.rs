// Settings → prompt-shape conversion helpers (the thin `From` the spec calls for):
// pure functions of `WinsttSettings` shared by the LLM commands, the warmup loop
// and the STT prompting path.

use crate::winstt::llm::{
    self, PresetEntry as LlmPresetEntry, PresetKey as LlmPresetKey, PresetLevel as LlmPresetLevel,
    ThinkingEffort as LlmEffort, Vocab, merge_presets_with_custom_modifiers,
};
use crate::winstt::settings_schema::{
    EffortLevel as SettingsOpenRouterEffort, LlmFeatureBase, LlmProvider,
    PresetEntry as SettingsPreset, PresetKey as SettingsPresetKey, PresetLevel as SettingsLevel,
    ThinkingEffort as SettingsEffort, WinsttSettings,
};

// ── settings → prompt-shape conversions (the thin `From` the spec calls for) ──

pub(crate) fn to_llm_level(level: SettingsLevel) -> LlmPresetLevel {
    match level {
        SettingsLevel::Light => LlmPresetLevel::Light,
        SettingsLevel::Medium => LlmPresetLevel::Medium,
        SettingsLevel::High => LlmPresetLevel::High,
        SettingsLevel::Caveman => LlmPresetLevel::Caveman,
    }
}

pub(crate) fn to_llm_key(key: SettingsPresetKey) -> LlmPresetKey {
    match key {
        SettingsPresetKey::Neutral => LlmPresetKey::Neutral,
        SettingsPresetKey::Formal => LlmPresetKey::Formal,
        SettingsPresetKey::Friendly => LlmPresetKey::Friendly,
        SettingsPresetKey::Technical => LlmPresetKey::Technical,
        SettingsPresetKey::Concise => LlmPresetKey::Concise,
        SettingsPresetKey::Summarize => LlmPresetKey::Summarize,
        SettingsPresetKey::Reorder => LlmPresetKey::Reorder,
        SettingsPresetKey::Restructure => LlmPresetKey::Restructure,
        SettingsPresetKey::RewordForClarity => LlmPresetKey::RewordForClarity,
        SettingsPresetKey::Translate => LlmPresetKey::Translate,
    }
}

pub(crate) fn to_llm_preset(p: &SettingsPreset) -> LlmPresetEntry {
    LlmPresetEntry::Builtin {
        key: to_llm_key(p.key),
        level: p.level.map(to_llm_level),
        target_lang: p.target_lang.clone(),
    }
}

pub(crate) fn to_llm_custom(
    m: &crate::winstt::settings_schema::CustomModifier,
) -> llm::CustomModifier {
    llm::CustomModifier {
        id: m.id.clone(),
        name: m.name.clone(),
        prompt: m.prompt.clone(),
        enabled: m.enabled,
        levels_enabled: m.levels_enabled,
        level: m.level.map(to_llm_level),
    }
}

pub(crate) fn to_llm_effort(e: SettingsEffort) -> LlmEffort {
    match e {
        SettingsEffort::Off => LlmEffort::Off,
        SettingsEffort::Low => LlmEffort::Low,
        SettingsEffort::Medium => LlmEffort::Medium,
        SettingsEffort::High => LlmEffort::High,
    }
}

pub(crate) fn openrouter_effort_value(e: SettingsOpenRouterEffort) -> &'static str {
    match e {
        SettingsOpenRouterEffort::Low => "low",
        SettingsOpenRouterEffort::Medium => "medium",
        SettingsOpenRouterEffort::High => "high",
    }
}

/// Reasoning effort carries an extra `off` step (disables reasoning) on top of
/// the verbosity scale. The transport turns `"off"` into
/// `reasoning: { enabled: false }`; the others into `reasoning: { effort }`.
pub(crate) fn openrouter_reasoning_value(e: SettingsEffort) -> &'static str {
    match e {
        SettingsEffort::Off => "off",
        SettingsEffort::Low => "low",
        SettingsEffort::Medium => "medium",
        SettingsEffort::High => "high",
    }
}

pub(crate) fn openrouter_options(base: &LlmFeatureBase) -> llm::OpenRouterRequestOptions {
    llm::OpenRouterRequestOptions {
        reasoning_effort: Some(openrouter_reasoning_value(base.reasoning_effort).to_string()),
        verbosity: Some(openrouter_effort_value(base.verbosity).to_string()),
        max_output_tokens: base.max_output_tokens.filter(|v| *v > 0),
    }
}

/// Build the prompt-shape preset list (builtins + enabled custom modifiers) from
/// the persisted dictation settings.
pub(crate) fn dictation_presets(settings: &WinsttSettings) -> Vec<LlmPresetEntry> {
    let builtins: Vec<LlmPresetEntry> = settings
        .llm
        .dictation
        .presets
        .iter()
        .map(to_llm_preset)
        .collect();
    let customs: Vec<llm::CustomModifier> = settings
        .llm
        .dictation
        .custom_modifiers
        .iter()
        .map(to_llm_custom)
        .collect();
    merge_presets_with_custom_modifiers(&builtins, &customs)
}

pub(crate) fn asr_cleanup_prompt(settings: &WinsttSettings) -> String {
    llm::build_asr_cleanup_prompt(&dictation_presets(settings))
}

// ── settings → vocab / replacement-pairs ──────────────────────────────────

/// The exact system/user scaffolding a real dictation request sends, built with
/// an EMPTY transcript and EMPTY context. The warm-up sends this once through
/// `/api/chat` so llama.cpp caches the static prompt prefix — the transcript is
/// interpolated at the very END of the user prompt, so a real dictation then
/// only prefills the spoken words instead of paying the full system-prompt
/// ingest on the user's first phrase.
pub(crate) struct DictationPromptPrimeInputs {
    pub dictionary_auto_add_enabled: bool,
    pub effort: llm::ThinkingEffort,
    pub system_prompt: String,
    pub user_prompt: String,
}

pub(crate) fn dictation_prompt_prime_inputs(
    settings: &WinsttSettings,
) -> DictationPromptPrimeInputs {
    let presets = dictation_presets(settings);
    let vocab = build_vocab(settings);
    DictationPromptPrimeInputs {
        dictionary_auto_add_enabled: settings.llm.dictation.dictionary_auto_add_enabled,
        effort: to_llm_effort(settings.llm.dictation.base.thinking_effort),
        system_prompt: llm::build_dictation_system_prompt_for_model(
            &presets,
            "",
            &vocab,
            ollama_tier_model(
                settings.llm.dictation.base.provider,
                &settings.llm.dictation.base.model,
            ),
        ),
        user_prompt: llm::dictation_user_prompt_for_presets(&presets, ""),
    }
}

/// The Ollama model name prompt tiering keys on, or `None` when the feature
/// runs a cloud provider / has no model configured (cloud models always get
/// the full-tier prompt and envelope).
pub(crate) fn ollama_tier_model(provider: LlmProvider, model: &str) -> Option<&str> {
    let trimmed = model.trim();
    (matches!(provider, LlmProvider::Ollama) && !trimmed.is_empty()).then_some(trimmed)
}

pub(crate) fn build_vocab(settings: &WinsttSettings) -> Vocab {
    // Per-section offload toggles (Vocabulary tab): when the user routes a section away from the
    // LLM, its block is omitted from the prompt entirely and the deterministic path owns it — the
    // encoder model for dictionary terms, the fuzzy expander for snippets. Replacement pairs ride
    // with the dictionary toggle prompt-wise, but are deterministically re-applied post-pass
    // either way (`actions::post_process`).
    let dictionary: Vec<String> = if settings.general.llm_handles_dictionary {
        // Vocabulary words = entries WITHOUT a replacement (canonical spellings). Replacement-pair
        // entries are surfaced only in the <replacement-pairs> block, so their misheard `term` is
        // not also listed as a "preferred term".
        settings
            .dictionary
            .iter()
            .filter(|d| d.replacement.as_deref().map_or("", str::trim).is_empty())
            .map(|d| d.term.clone())
            .collect()
    } else {
        Vec::new()
    };
    let snippets: Vec<(String, String)> = if settings.general.llm_handles_snippets {
        settings
            .snippets
            .iter()
            .map(|s| (s.trigger.clone(), s.expansion.clone()))
            .collect()
    } else {
        Vec::new()
    };
    Vocab {
        dictionary,
        replacement_pairs: if settings.general.llm_handles_dictionary {
            replacement_pairs(settings)
        } else {
            Vec::new()
        },
        snippets,
    }
}

/// Replacement pairs are the dictionary entries that carry a replacement value. A whitespace-only
/// replacement counts as ABSENT (trimmed), matching how `build_vocab` and `actions::post_process`
/// classify vocab-vs-pair — otherwise the same entry would be both a vocab word (trimmed → empty)
/// and a pair that rewrites the term to blanks.
pub(crate) fn replacement_pairs(settings: &WinsttSettings) -> Vec<(String, String)> {
    settings
        .dictionary
        .iter()
        .filter_map(|d| {
            d.replacement
                .as_ref()
                .filter(|r| !r.trim().is_empty())
                .map(|r| (d.term.clone(), r.clone()))
        })
        .collect()
}
