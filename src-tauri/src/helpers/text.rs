//! Unicode script classifiers shared by STT timing and TTS text frontends.
//!
//! There is deliberately more than one "is CJK" predicate: each caller ports a different
//! upstream rule, and widening one to another's range set would change its output.
//!
//! - [`is_cjk_unified_ideograph`] — only the basic CJK Unified Ideographs block
//!   (U+4E00–U+9FFF), the `[一-鿿]` regex the CosyVoice3 / OmniVoice Python
//!   frontends use to detect Chinese text. Kana and Hangul must NOT match there.
//! - [`is_spaceless_cjk_char`] — Han (incl. Extension A + compatibility ideographs) plus
//!   kana: scripts written without spaces, where every character is a valid word cut.
//! - [`is_audio8_cjk_char`] — the Audio8 upstream `_CJK_RANGES` table (adds Hangul,
//!   CJK punctuation, full-width forms and the supplementary ideograph planes).

/// Basic CJK Unified Ideographs block only (U+4E00–U+9FFF).
pub fn is_cjk_unified_ideograph(c: char) -> bool {
    ('\u{4E00}'..='\u{9FFF}').contains(&c)
}

/// Han ideographs (Extension A, basic block, compatibility) plus hiragana/katakana.
pub fn is_spaceless_cjk_char(c: char) -> bool {
    matches!(
        c as u32,
        0x3040..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF
    )
}

/// Audio8 upstream `_CJK_RANGES`.
const AUDIO8_CJK_RANGES: &[(char, char)] = &[
    ('\u{1100}', '\u{11ff}'),
    ('\u{2e80}', '\u{2fdf}'),
    ('\u{3000}', '\u{303f}'),
    ('\u{3040}', '\u{30ff}'),
    ('\u{3100}', '\u{31ff}'),
    ('\u{3400}', '\u{4dbf}'),
    ('\u{4e00}', '\u{9fff}'),
    ('\u{a960}', '\u{a97f}'),
    ('\u{ac00}', '\u{d7a3}'),
    ('\u{d7b0}', '\u{d7ff}'),
    ('\u{f900}', '\u{faff}'),
    ('\u{fe30}', '\u{fe4f}'),
    ('\u{ff01}', '\u{ff9f}'),
    ('\u{20000}', '\u{2fa1f}'),
];

/// Whether `c` falls in the Audio8 upstream `_CJK_RANGES` table.
pub fn is_audio8_cjk_char(c: char) -> bool {
    AUDIO8_CJK_RANGES
        .iter()
        .any(|&(lo, hi)| (lo..=hi).contains(&c))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn variants_differ_where_upstreams_differ() {
        // Han: all three.
        for f in [
            is_cjk_unified_ideograph,
            is_spaceless_cjk_char,
            is_audio8_cjk_char,
        ] {
            assert!(f('中'));
            assert!(!f('a'));
        }
        // Kana: not a Chinese-text marker.
        assert!(!is_cjk_unified_ideograph('か'));
        assert!(is_spaceless_cjk_char('か'));
        assert!(is_audio8_cjk_char('か'));
        // Hangul: only the Audio8 table.
        assert!(!is_spaceless_cjk_char('한'));
        assert!(is_audio8_cjk_char('한'));
        // Extension A.
        assert!(!is_cjk_unified_ideograph('\u{3400}'));
        assert!(is_spaceless_cjk_char('\u{3400}'));
    }
}
