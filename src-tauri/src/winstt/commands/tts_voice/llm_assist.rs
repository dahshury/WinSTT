//! The LLM-backed voice-authoring helpers: voice-design prompt authoring, inline
//! paralinguistic tagging, and the read-aloud post-processing hook.

use super::*;

// ── shared LLM plumbing ──────────────────────────────────────────────────────

/// User-driven and short: fail rather than leave a dialog spinning. (Listen
/// post-processing's 300 s exists only because it summarizes hour-long
/// transcripts; the playground uses this same 60 s ceiling.)
pub(super) const TTS_VOICE_LLM_TIMEOUT: Duration = Duration::from_secs(60);

/// Guard against runaway free-text input on either LLM command.
pub(super) const MAX_INPUT_CHARS: usize = 4_000;

/// Is `base` runnable — a usable model for whichever provider it names?
///
/// Deliberately strict on the OpenRouter arm: a saved API key with no model
/// selected is NOT ready, because the request would otherwise fall through to
/// `openrouter/auto`, a different and unasked-for model.
pub(super) fn llm_base_ready(
    settings: &WinsttSettings,
    base: &LlmFeatureBase,
) -> Result<(), String> {
    let ready = match base.provider {
        LlmProvider::Openrouter => {
            !settings.llm.openrouter_api_key.trim().is_empty()
                && !base.openrouter_model.trim().is_empty()
        }
        LlmProvider::AppleIntelligence => true,
        LlmProvider::Ollama => !base.model.trim().is_empty(),
    };
    if ready {
        Ok(())
    } else {
        Err("No post-processing model is configured".to_string())
    }
}

/// Availability of the DICTATION post-processor — the general-purpose model the
/// settings-surface authoring tools (voice design, the standalone tag command)
/// run on. Same contract as `listen_post_process::post_processing_ready`.
///
/// The read-aloud PIPELINE does not use this: it has its own assigned
/// configuration and therefore its own base (see `read_aloud_base`).
pub(super) fn post_processing_ready(settings: &WinsttSettings) -> Result<(), String> {
    if !settings.llm.dictation.enabled {
        return Err("AI post-processing is disabled in Settings".to_string());
    }
    llm_base_ready(settings, &settings.llm.dictation.base)
}

/// The model the read-aloud pipeline runs on — its own assigned configuration's
/// base, NOT dictation's. A cloud read-aloud pass alongside a local dictation
/// pass is a supported combination, so the two must be able to differ.
pub(super) fn read_aloud_base(settings: &WinsttSettings) -> &LlmFeatureBase {
    &settings.llm.read_aloud.base
}

/// One LLM call over `base`. Pure text → text.
pub(super) async fn run_voice_llm(
    settings: &WinsttSettings,
    base: &LlmFeatureBase,
    mgr: &Arc<LlmManager>,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    let call = async {
        match base.provider {
            LlmProvider::AppleIntelligence => llm_commands::apple_intelligence_chat(
                system_prompt,
                user_prompt,
                base.max_output_tokens.filter(|v| *v > 0),
            ),
            LlmProvider::Openrouter => {
                mgr.openrouter_chat(
                    &settings.llm.openrouter_api_key,
                    &base.openrouter_model,
                    system_prompt,
                    user_prompt,
                    // The 5th argument is the FALLBACK TEXT returned when the
                    // structured `{ "text": … }` envelope cannot be parsed — NOT
                    // a fallback model. Empty, so an unparseable answer lands in
                    // the empty-result branch below instead of returning junk.
                    "",
                    openrouter_options(base),
                    Some(&mgr.next_request_id()),
                )
                .await
            }
            LlmProvider::Ollama => {
                mgr.ollama_transform(
                    &settings.llm.endpoint,
                    &base.model,
                    system_prompt,
                    user_prompt,
                    "", // same: envelope-salvage fallback text, not a model
                    to_llm_effort(base.thinking_effort),
                    &mgr.next_request_id(),
                )
                .await
            }
        }
    };
    match tokio::time::timeout(TTS_VOICE_LLM_TIMEOUT, call).await {
        Ok(Ok(answer)) if !answer.trim().is_empty() => Ok(answer.trim().to_string()),
        Ok(Ok(_)) => Err("The model returned an empty result".to_string()),
        Ok(Err(err)) => Err(err),
        Err(_) => Err(format!(
            "Generating timed out after {} seconds. Try a smaller model or lower thinking effort.",
            TTS_VOICE_LLM_TIMEOUT.as_secs()
        )),
    }
}

pub(super) fn validated_input(raw: &str, empty_message: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(empty_message.to_string());
    }
    if trimmed.chars().count() > MAX_INPUT_CHARS {
        return Err("That is too long to process".to_string());
    }
    Ok(trimmed.to_string())
}

/// Openers a chat model reaches for when it announces its answer instead of just
/// giving it. Matched only on the LEADING lines, and only when a real line
/// follows, so a description that happens to begin this way is never lost.
pub(super) const PREAMBLE_OPENERS: [&str; 8] = [
    "sure",
    "certainly",
    "absolutely",
    "of course",
    "here is",
    "here's",
    "okay",
    "ok,",
];

/// Is this line an announcement rather than the answer? Either it ends in `:`
/// ("Here's the voice-design instruction:") or it opens with one of the stock
/// acknowledgements.
pub(super) fn is_preamble_line(line: &str) -> bool {
    let lower = line.trim().to_lowercase();
    lower.ends_with(':') || PREAMBLE_OPENERS.iter().any(|open| lower.starts_with(open))
}

/// Models like to wrap answers in quotes, code fences, or a "Sure! Here is…"
/// preamble line. Strip that down to the one line we asked for.
///
/// The preamble pass drops LEADING announcement lines only, and only while a
/// non-announcement line survives them — an answer that is nothing but a
/// preamble is kept whole rather than reduced to nothing. Remaining lines are
/// then joined, because a model wrapping ONE sentence across two lines is the
/// common case and picking a single line would truncate it.
pub(super) fn sanitize_single_line(answer: &str) -> String {
    let mut text = answer.trim();
    if let Some(rest) = text.strip_prefix("```") {
        // Drop the fence's info string, then everything after the closing fence.
        let body = rest.split_once("```").map_or(rest, |(body, _)| body);
        text = body.split_once('\n').map_or(body, |(_, body)| body);
    }
    let text = text
        .trim()
        .trim_matches(['"', '\'', '“', '”', '‘', '’'])
        .trim();
    let lines: Vec<&str> = text.lines().collect();
    let start = lines
        .iter()
        .position(|line| !(line.trim().is_empty() || is_preamble_line(line)))
        .unwrap_or(0);
    let body = lines[start..].join("\n");
    body.trim()
        .trim_matches(['"', '\'', '“', '”', '‘', '’'])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Hard-clip to `max_chars` at a WORD boundary — models routinely overshoot an
/// instructed character budget, and a prompt cut mid-word reads as a bug. A
/// single word longer than the whole budget has no boundary to cut at, so it is
/// cut at the budget: the cap is the invariant, the boundary is best-effort.
pub(super) fn clip_to_chars(text: &str, max_chars: usize) -> String {
    let text = text.trim();
    if max_chars == 0 {
        return String::new();
    }
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let cut = text
        .char_indices()
        .nth(max_chars)
        .map_or(text.len(), |(byte, _)| byte);
    let window = &text[..cut];
    let clipped = match window.rfind(char::is_whitespace) {
        Some(boundary) if boundary > 0 => &window[..boundary],
        // One unbroken word wider than the budget: the cap wins.
        _ => window,
    };
    clipped
        .trim_end()
        .trim_end_matches([',', ';', ':', '-', '—', '–'])
        .trim_end()
        .to_string()
}

// ── 1. voice-design prompt authoring ─────────────────────────────────────────

pub(super) const VOICE_DESIGN_SYSTEM_PROMPT: &str = "You write voice-design instructions for a text-to-speech model. Given a description of a character or a speaking style, produce ONE instruction that describes the VOICE only: apparent age and gender, pitch, timbre, accent, pace, emotion, and delivery. Never name the character or any real person, never describe their appearance or backstory, never write anything the speaker says, never invent a script or dialogue. Output one single line of plain prose: no quotes, no markdown, no bullet points, no headings, no preamble, no explanation, no trailing commentary.";

pub(super) fn voice_design_user_prompt(description: &str, max_chars: usize) -> String {
    format!(
        "Write the voice-design instruction for this character description. Hard limit: {max_chars} characters on ONE line. Example of the required style: \"A deep, gravelly middle-aged American man speaking in a low, controlled, menacing near-whisper.\"\n\nDESCRIPTION:\n{description}"
    )
}

/// The design-prompt budget for the model the user has selected, falling back to
/// the catalog constant when the selection is not a voice-design row (the dialog
/// can only be opened on one that is, but settings are user-editable JSON).
pub(super) fn voice_design_budget(settings: &WinsttSettings) -> usize {
    catalog::find(&settings.tts.model)
        .map(|m| m.voice_design_max_chars)
        .filter(|max| *max > 0)
        .unwrap_or(VOICE_DESIGN_PROMPT_MAX_CHARS) as usize
}

// ── 2. inline paralinguistic tagging ─────────────────────────────────────────

pub(super) fn tag_system_prompt(syntax: TagSyntax, allowed: &[String]) -> String {
    let vocabulary = allowed
        .iter()
        .map(|tag| syntax.wrap(tag))
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "You annotate text for a text-to-speech engine that renders inline paralinguistic tags. Insert tags ONLY from this exact vocabulary, written exactly as shown, delimiters included: {vocabulary}. Rules: reproduce every word of the original text unchanged, in the same order, with the same punctuation - you may only ADD tags; put a tag between words or sentences where the delivery genuinely calls for it; never invent a tag outside the vocabulary; never change the delimiter characters; use at most one tag per sentence and prefer none over a forced one; if nothing fits, return the text unchanged. Output only the annotated text: no preamble, no commentary, no code fences."
    )
}

/// Normalize the caller's vocabulary: accept `laugh`, `<laugh>` or `[laugh]` and
/// store the BARE name, dropping empties and duplicates.
pub(super) fn normalize_allowed_tags(allowed: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for tag in allowed {
        let bare = tag.trim().trim_matches(['<', '>', '[', ']']).trim();
        if bare.is_empty() {
            continue;
        }
        let bare = bare.to_lowercase();
        if !out.contains(&bare) {
            out.push(bare);
        }
    }
    out
}

/// A tag is ONE bare word — `laugh`, `long_sigh`, `mm-hmm`. A bracketed run with
/// spaces or punctuation inside it (`< 10 and y >`, `<john@example.com>`,
/// `[see fig. 3]`) can never be an invented tag, so it survives verbatim
/// regardless of provenance. An EMPTY run (`<>`) is model debris and counts as
/// tag-shaped so it is dropped.
pub(super) fn is_tag_shaped(inner: &str) -> bool {
    inner.is_empty()
        || inner
            .chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
}

/// The two delimiter pairs any shipped engine uses. A run in either one is a
/// tag CANDIDATE; which one the selected engine actually reads is `TagSyntax`.
pub(super) const KNOWN_DELIMITERS: [(char, char); 2] = [('<', '>'), ('[', ']')];

/// One `<…>` / `[…]` run, plus the prose that preceded it.
pub(super) struct BracketRun<'a> {
    /// Text between the previous run (or the start) and this one.
    before: &'a str,
    /// Opening delimiter — identifies which syntax the run is written in.
    open: char,
    /// Contents, trimmed and lowercased (the form tag names are compared in).
    inner: String,
    /// The whole run including both delimiters, exactly as written.
    raw: &'a str,
}

/// Split `text` into its bracketed runs and the prose after the last one. An
/// UNTERMINATED bracket ends the scan: nothing past it can be a complete run,
/// and treating the rest of the text as one giant run would let a lone `<` in
/// prose (`if x < 10`) swallow it. Byte slicing is always on char boundaries
/// (`find` returns them and the delimiters are ASCII), so multibyte text is safe.
pub(super) fn scan_bracket_runs(text: &str) -> (Vec<BracketRun<'_>>, &str) {
    let mut runs = Vec::new();
    let mut rest = text;
    while let Some(open_at) = rest.find(|c| KNOWN_DELIMITERS.iter().any(|(open, _)| *open == c)) {
        let open = rest[open_at..].chars().next().unwrap_or('<');
        let close = KNOWN_DELIMITERS
            .iter()
            .find(|(o, _)| *o == open)
            .map_or('>', |(_, c)| *c);
        let after_open = open_at + open.len_utf8();
        let Some(close_rel) = rest[after_open..].find(close) else {
            break;
        };
        let close_at = after_open + close_rel;
        let end = close_at + close.len_utf8();
        runs.push(BracketRun {
            before: &rest[..open_at],
            open,
            inner: rest[after_open..close_at].trim().to_lowercase(),
            raw: &rest[open_at..end],
        });
        rest = &rest[end..];
    }
    (runs, rest)
}

/// How many times the user's OWN text contains each tag-shaped bracketed run,
/// keyed by (delimiter, name). This is the provenance oracle: a tag-shaped run
/// in the model's answer that this multiset cannot account for was INVENTED by
/// the model, whichever delimiters it chose.
pub(super) fn authored_tag_runs(original: &str) -> HashMap<(char, String), usize> {
    let mut counts: HashMap<(char, String), usize> = HashMap::new();
    let (runs, _) = scan_bracket_runs(original);
    for run in runs {
        if is_tag_shaped(&run.inner) {
            *counts.entry((run.open, run.inner)).or_default() += 1;
        }
    }
    counts
}

/// Deterministic safety net over the model's answer. Models WILL emit tags
/// outside the vocabulary, and WILL reach for the other syntax's brackets —
/// `[laughs]` is the dominant convention in training corpora, so it is the most
/// likely wrong answer to a request for `<laugh>`.
///
/// The decision is made on PROVENANCE, because shape alone cannot separate the
/// failure modes from the user's own copy: an invented `[laughs]` and a typed
/// `[sic]` are the same shape, and `original` is the only thing that tells them
/// apart. Per bracketed run:
///   * an allowed name in the REQUESTED syntax is KEPT, re-emitted canonically
///     (`< Laugh >` → `<laugh>`) because the engine matches an exact token;
///   * any other tag-shaped run the ORIGINAL text cannot account for was invented
///     and is DELETED, in either syntax — an invented `<whisper>`, and equally an
///     invented `[laughs]` under an angle-syntax engine, would otherwise be read
///     out loud as the word;
///   * everything the original already contained survives verbatim. Read-aloud
///     runs this over ARBITRARY selected text where `<` and `[` are ordinary
///     prose — `<name>` in a mail-merge template, `[sic]`, a `[1]` citation
///     marker. Deleting those would silently eat words the user asked to hear,
///     and `comparable_words` cannot catch it: it discards tag-shaped runs on
///     both sides, so the loss compares equal.
pub(super) fn strip_unknown_tags(
    answer: &str,
    original: &str,
    syntax: TagSyntax,
    allowed: &[String],
) -> String {
    let target = syntax.delimiters();
    let mut authored = authored_tag_runs(original);
    let (runs, tail) = scan_bracket_runs(answer);
    let mut out = String::with_capacity(answer.len());
    for run in runs {
        // Text before the run always survives.
        out.push_str(run.before);
        let in_target_syntax = target.is_some_and(|(open, _)| open == run.open);
        if in_target_syntax && allowed.contains(&run.inner) {
            out.push_str(&syntax.wrap(&run.inner));
            continue;
        }
        if !is_tag_shaped(&run.inner) {
            out.push_str(run.raw);
            continue;
        }
        // Tag-shaped and not a usable tag: keep it only while the original still
        // has an unclaimed occurrence of exactly this run. Counting (rather than
        // a set test) means a model that DUPLICATES the user's `[1]` still has
        // the copy removed.
        match authored.get_mut(&(run.open, run.inner.clone())) {
            Some(remaining) if *remaining > 0 => {
                *remaining -= 1;
                out.push_str(run.raw);
            }
            _ => {}
        }
    }
    out.push_str(tail);
    collapse_whitespace(&out)
}

/// Tidy the double spaces and orphaned spaces-before-punctuation that removing a
/// run leaves behind, without touching line structure.
pub(super) fn collapse_whitespace(text: &str) -> String {
    text.lines()
        .map(|line| {
            let joined = line.split_whitespace().collect::<Vec<_>>().join(" ");
            joined
                .replace(" ,", ",")
                .replace(" .", ".")
                .replace(" !", "!")
                .replace(" ?", "?")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The words of `text`, lowercased and stripped of punctuation and of every
/// TAG-SHAPED bracketed run. Used to prove the model only ADDED tags.
///
/// Only tag-shaped runs are discarded, for the same reason
/// [`strip_unknown_tags`] never touches the others: a lone `<` in the user's
/// prose (`if x < 10`) must not swallow the whole remainder of the comparison,
/// or a rewrite after that point would compare equal and slip through.
pub(super) fn comparable_words(text: &str) -> Vec<String> {
    let (runs, tail) = scan_bracket_runs(text);
    let mut cleaned = String::with_capacity(text.len());
    for run in runs {
        cleaned.push_str(run.before);
        if !is_tag_shaped(&run.inner) {
            cleaned.push_str(run.raw);
        }
        cleaned.push(' ');
    }
    cleaned.push_str(tail);
    cleaned
        .split_whitespace()
        .map(|word| {
            word.chars()
                .filter(|c| c.is_alphanumeric())
                .collect::<String>()
                .to_lowercase()
        })
        .filter(|word| !word.is_empty())
        .collect()
}

/// One annotation round-trip: prompt `base`'s model, then DETERMINISTICALLY
/// reduce its answer to "the original words, plus allowed tags in the requested
/// syntax". Shared by the command below (which reports the failure) and by the
/// read-aloud hook (which swallows it), so both halves apply exactly the same
/// filtering — an invented `<whisper>` must never reach the synthesizer and be
/// read out as a word. `base` differs between the two: the command is a settings
/// tool and runs on dictation's model, the hook is part of the read and runs on
/// read-aloud's.
pub(super) async fn tag_text(
    settings: &WinsttSettings,
    base: &LlmFeatureBase,
    mgr: &Arc<LlmManager>,
    text: &str,
    syntax: TagSyntax,
    allowed: &[String],
) -> Result<String, String> {
    let answer = run_voice_llm(
        settings,
        base,
        mgr,
        &tag_system_prompt(syntax, allowed),
        &format!("Annotate this text.\n\nTEXT:\n{text}"),
    )
    .await?;
    // `text` is the provenance oracle: a tag-shaped bracketed run the answer
    // carries but the input never had was invented by the model.
    let tagged = strip_unknown_tags(&answer, text, syntax, allowed);
    if comparable_words(&tagged) != comparable_words(text) {
        return Err(
            "The model rewrote the text instead of only adding tags — try again, or use a stronger post-processing model."
                .to_string(),
        );
    }
    Ok(tagged)
}

/// The selected model's tag vocabulary, normalized, paired with its syntax.
/// `None` when the row has no vocabulary (every engine but Maya1 and
/// Chatterbox Turbo) or the id is not a catalog row at all — settings are
/// user-editable JSON, so an unknown id is a normal input here.
pub(super) fn selected_tag_vocabulary(
    settings: &WinsttSettings,
) -> Option<(TagSyntax, Vec<String>)> {
    let entry = catalog::find(&settings.tts.model)?;
    let syntax = entry.tag_syntax;
    let owned: Vec<String> = entry.tags.iter().map(|tag| (*tag).to_string()).collect();
    let allowed = normalize_allowed_tags(&owned);
    if syntax == TagSyntax::None || allowed.is_empty() {
        return None;
    }
    Some((syntax, allowed))
}

/// Read-aloud hook: annotate `text` with the SELECTED model's inline tags when
/// the user turned `tts.inlineTags` on and the pipeline can actually run.
///
/// FAIL-SOFT by construction, and that asymmetry with the command is deliberate:
/// the user pressed "read this aloud", not "annotate this". Every refusal — the
/// toggle is off, the engine has no vocabulary, no post-processing model is
/// configured, the LLM errored or timed out, the model rewrote the prose —
/// returns the ORIGINAL text so the selection is still spoken.
///
/// `cancel` is the READ's own token (see `TtsManager::track_request`). This phase
/// sits between the Escape shortcut being armed and playback starting, and can
/// last the full [`TTS_VOICE_LLM_TIMEOUT`], so it must be interruptible: firing
/// the token both returns immediately AND drops the in-flight LLM future, which
/// aborts the request rather than leaving a doomed round-trip running. The caller
/// re-checks the cancel state afterwards and abandons the read.
///
/// Local-source only: the flag describes a LOCAL catalog row's tag vocabulary,
/// and a cloud voice would just read the delimiters out loud.
pub(crate) async fn annotate_for_read_aloud(
    app: &AppHandle,
    text: &str,
    cancel: &CancellationToken,
) -> String {
    let settings = read_settings(app);
    if !settings.tts.inline_tags || settings.tts.source != TtsSource::Local {
        return text.to_string();
    }
    let Some((syntax, allowed)) = selected_tag_vocabulary(&settings) else {
        return text.to_string();
    };
    // Same length ceiling as the command: a book-length selection would blow the
    // context window and stall the read behind a doomed round-trip.
    let Ok(input) = validated_input(text, "There is no text to annotate") else {
        return text.to_string();
    };
    // The READ-ALOUD base, not dictation's: this pass belongs to the read
    // pipeline, so it runs on whatever configuration Read aloud is assigned.
    // Note it is NOT gated on `llm.read_aloud.enabled` — that flag turns the
    // MODIFIER pass on, while tagging is owned by its own `tts.inlineTags`
    // toggle, checked above. Both just need the model to be runnable.
    let base = read_aloud_base(&settings);
    if let Err(reason) = llm_base_ready(&settings, base) {
        log::debug!("[tts] inline tags skipped: {reason}");
        return text.to_string();
    }
    let Some(llm) = app.try_state::<Arc<LlmManager>>() else {
        return text.to_string();
    };
    let mgr = llm.inner().clone();
    let annotated = tokio::select! {
        biased;
        () = cancel.cancelled() => {
            log::debug!("[tts] inline tagging cancelled before the read started");
            return text.to_string();
        }
        result = tag_text(&settings, base, &mgr, &input, syntax, &allowed) => result,
    };
    match annotated {
        Ok(tagged) => tagged,
        Err(reason) => {
            log::warn!("[tts] inline tagging failed, reading the text unannotated: {reason}");
            text.to_string()
        }
    }
}

// ── read-aloud post-processing (modifiers) ───────────────────────────────────

/// The read-aloud modifier list in prompt shape: the persisted built-ins plus
/// every ENABLED custom modifier, in the same order `merge_presets_with_custom_modifiers`
/// produces for dictation and transforms.
///
/// Reads `llm.read_aloud` — deliberately NOT `llm.dictation`. Those modifiers
/// shape what lands on the KEYBOARD; these shape what reaches the SYNTHESIZER,
/// and "summarize what I dictated" and "summarize what you are about to read to
/// me" are different intents.
pub(super) fn read_aloud_presets(settings: &WinsttSettings) -> Vec<llm::PresetEntry> {
    let builtins: Vec<llm::PresetEntry> = settings
        .llm
        .read_aloud
        .presets
        .iter()
        .map(llm_conversions::to_llm_preset)
        .collect();
    let customs: Vec<llm::CustomModifier> = settings
        .llm
        .read_aloud
        .custom_modifiers
        .iter()
        .map(llm_conversions::to_llm_custom)
        .collect();
    llm::merge_presets_with_custom_modifiers(&builtins, &customs)
}

/// True when the merged list carries at least one operation that actually
/// changes the text. `neutral` is the no-op tone (the base cleanup prompt runs
/// for every request and is not itself an operation), so a list of just
/// `[neutral]` — the default — must not spend an LLM round-trip before the
/// first word is spoken.
pub(super) fn has_active_read_aloud_operation(presets: &[llm::PresetEntry]) -> bool {
    presets.iter().any(|entry| {
        !matches!(
            entry,
            llm::PresetEntry::Builtin {
                key: llm::PresetKey::Neutral,
                ..
            }
        )
    })
}

/// Rewrite `text` with the user's READ-ALOUD modifiers (summarize, concise,
/// translate, custom…) before it is synthesized.
///
/// FAIL-SOFT, for the same reason [`annotate_for_read_aloud`] is: the user
/// pressed "read this", not "rewrite this". Every refusal — the toggle is off,
/// post-processing is off or unconfigured, no operation is active, the text is
/// too long, the LLM errored or timed out, the answer came back empty — returns
/// the ORIGINAL text so the selection is still spoken.
///
/// `cancel` is the read's own token, so Escape drops the in-flight request
/// instead of leaving the user waiting on a read they already abandoned.
pub(super) async fn apply_read_aloud_modifiers(
    app: &AppHandle,
    text: &str,
    cancel: &CancellationToken,
) -> String {
    let settings = read_settings(app);
    if !settings.llm.read_aloud.enabled {
        return text.to_string();
    }
    let base = read_aloud_base(&settings);
    if let Err(reason) = llm_base_ready(&settings, base) {
        log::debug!("[tts] read-aloud modifiers skipped: {reason}");
        return text.to_string();
    }
    let presets = read_aloud_presets(&settings);
    if !has_active_read_aloud_operation(&presets) {
        return text.to_string();
    }
    // Same ceiling as the tag pass: a book-length selection would blow the
    // context window and stall the read behind a doomed round-trip.
    let Ok(input) = validated_input(text, "There is no text to process") else {
        return text.to_string();
    };
    let Some(llm_state) = app.try_state::<Arc<LlmManager>>() else {
        return text.to_string();
    };
    let mgr = llm_state.inner().clone();
    let system_prompt = llm::build_system_prompt_tiered(
        &presets,
        llm_commands::ollama_tier_model(base.provider, &base.model)
            .is_some_and(llm::is_lite_ollama_model),
    );
    // The transforms user-prompt shape, not the dictation one: read-aloud text is
    // already-written prose the user pointed at, exactly like a transform's
    // selection — never a fresh speech transcript needing dictation framing.
    let user_prompt = llm::transforms_user_prompt_for_presets(&presets, &input);
    let processed = tokio::select! {
        biased;
        () = cancel.cancelled() => {
            log::debug!("[tts] read-aloud modifiers cancelled before the read started");
            return text.to_string();
        }
        result = run_voice_llm(&settings, base, &mgr, &system_prompt, &user_prompt) => result,
    };
    match processed {
        Ok(rewritten) if !rewritten.trim().is_empty() => rewritten,
        Ok(_) => text.to_string(),
        Err(reason) => {
            log::warn!("[tts] read-aloud modifiers failed, reading the text as-is: {reason}");
            text.to_string()
        }
    }
}

/// The WHOLE renderer-visible preparation a read-aloud request runs before a
/// single sample is synthesized, in the order the two passes must run:
///
///   1. MODIFIERS — rewrite the prose (summarize, translate, custom…).
///   2. INLINE TAGS — annotate the FINAL prose with the engine's paralinguistic
///      vocabulary.
///
/// The order is load-bearing: the tag pass proves the model only ADDED tags by
/// comparing its answer's words against its input, so it has to see the text
/// that will actually be spoken. Running it first would let the modifier pass
/// rewrite (and strip) the tags it just inserted.
///
/// Both halves are fail-soft, so this can delay a read but never cancel one.
/// Callers must still re-check `is_cancelled` afterwards: Escape during either
/// round-trip means the read is abandoned.
pub(crate) async fn prepare_read_aloud_text(
    app: &AppHandle,
    text: &str,
    cancel: &CancellationToken,
) -> String {
    let modified = apply_read_aloud_modifiers(app, text, cancel).await;
    if cancel.is_cancelled() {
        return modified;
    }
    annotate_for_read_aloud(app, &modified, cancel).await
}
