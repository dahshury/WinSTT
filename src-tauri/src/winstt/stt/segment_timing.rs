//! Sentence-sized transcript segments for engines that emit no segment timestamps of their own.
//!
//! File transcription decodes ~28 s VAD chunks. Whisper and Nemotron time their own output; the
//! other engines returned bare text, so a transcript got one timestamp per chunk (every 20–30 s).
//! Shrinking the chunks would fix the timing but cost decoder context, and on DirectML (Canary /
//! Cohere pad every encoder call to a fixed 28 s) up to 3× the encoder work. Instead:
//!
//! * [`from_tokens`] — CTC / transducer / frame-clocked decoders know when each token was emitted,
//!   so segments are cut on sentence ends and pauses with real timings, at no decode cost.
//! * [`estimate`] — AED / LLM decoders expose no alignment. Their text is split into sentences,
//!   placed on the chunk's VAD speech timeline by character share, and each boundary is snapped to
//!   the nearest real pause so it lands in silence. When a boundary has no single unambiguous
//!   pause to land in, the estimate reports itself unconfident and the caller measures the chunk
//!   with the word aligner instead ([`from_timed_units`] over [`text_units`]).

use std::ops::Range;

use super::Segment;

/// A segment never closes before spanning this long, so a lone "Yes." joins the next sentence.
const MIN_SEGMENT_S: f32 = 1.0;
/// A silence this long between two consecutive tokens ends a segment even without punctuation.
const PAUSE_BREAK_S: f32 = 0.8;
/// An unpunctuated run is cut at the next word once its segment spans this long.
const MAX_SEGMENT_S: f32 = 12.0;
/// Token times mark emission, which trails a word's onset slightly and precedes its end; widen each
/// segment by these margins, never past a neighbour.
const LEAD_S: f32 = 0.1;
const TAIL_S: f32 = 0.4;
/// A silence this long between two aligned words ends a segment even without punctuation (word
/// times bound the spoken word, unlike token emission times, so the threshold is shorter).
const WORD_PAUSE_BREAK_S: f32 = 0.5;
/// A VAD gap at least this long is a pause an estimated boundary may snap to.
const MIN_PAUSE_S: f32 = 0.3;
/// How far an estimated boundary may move to land in a real pause.
const SNAP_S: f32 = 1.5;

/// Whether a token piece begins a new word: SentencePiece `▁` / decoded leading space, or a CJK
/// character (CJK text has no spaces, so every character is a valid cut point).
fn starts_word(piece: &str) -> bool {
    piece.chars().next().is_some_and(|c| {
        c.is_whitespace() || c == '\u{2581}' || crate::helpers::text::is_spaceless_cjk_char(c)
    })
}

fn ends_sentence(piece: &str) -> bool {
    piece
        .trim_end()
        .ends_with(['.', '!', '?', '…', '。', '！', '？'])
}

/// Group units into segment ranges. A segment closes before a word-starting unit once it spans
/// [`MIN_SEGMENT_S`] and the previous unit ended a sentence or `paused(i)` reports a silence before
/// unit `i`, or unconditionally at [`MAX_SEGMENT_S`].
fn segment_ranges(
    pieces: &[&str],
    starts: &[f32],
    paused: impl Fn(usize) -> bool,
) -> Vec<Range<usize>> {
    let n = pieces.len().min(starts.len());
    let mut ranges = Vec::new();
    if n == 0 {
        return ranges;
    }
    let mut a = 0;
    for i in 1..n {
        if !starts_word(pieces[i]) {
            continue;
        }
        let span = starts[i] - starts[a];
        if span >= MAX_SEGMENT_S
            || (span >= MIN_SEGMENT_S && (paused(i) || ends_sentence(pieces[i - 1])))
        {
            ranges.push(a..i);
            a = i;
        }
    }
    ranges.push(a..n);
    ranges
}

/// Segment a timed token stream.
///
/// `pieces[i]` is token `i`'s surface text and `times[i]` its emission time in seconds (relative to
/// the decoded audio, whose length is `duration`). Cuts follow [`segment_ranges`], with a
/// [`PAUSE_BREAK_S`] gap between consecutive emissions counting as a pause. `render` turns a token
/// range into the engine's own normalized text, so segment texts match the transcript exactly.
pub(crate) fn from_tokens(
    pieces: &[&str],
    times: &[f32],
    duration: f32,
    mut render: impl FnMut(Range<usize>) -> String,
) -> Vec<Segment> {
    let ranges = segment_ranges(pieces, times, |i| times[i] - times[i - 1] >= PAUSE_BREAK_S);

    let mut out: Vec<Segment> = Vec::with_capacity(ranges.len());
    for (k, range) in ranges.iter().enumerate() {
        let text = render(range.clone());
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        let prev_end = out.last().map_or(0.0, |s| s.end);
        let next_start = ranges
            .get(k + 1)
            .map_or(duration, |r| times[r.start] - LEAD_S);
        let start = (times[range.start] - LEAD_S)
            .max(prev_end)
            .clamp(0.0, duration);
        let end = (times[range.end - 1] + TAIL_S)
            .min(next_start)
            .min(duration)
            .max(start);
        out.push(Segment {
            speaker: None,
            start,
            end,
            text: text.to_string(),
        });
    }
    out
}

/// Byte ranges of `text`'s alignment units: whitespace-separated words, except that each CJK
/// character is its own unit (those scripts have no spaces). Punctuation directly after a unit stays
/// attached to it, so `"here."` and `"好。"` are single units.
pub(crate) fn text_units(text: &str) -> Vec<Range<usize>> {
    let mut units: Vec<Range<usize>> = Vec::new();
    let mut open: Option<usize> = None;
    for (i, c) in text.char_indices() {
        let after = i + c.len_utf8();
        if c.is_whitespace() {
            if let Some(start) = open.take() {
                units.push(start..i);
            }
        } else if crate::helpers::text::is_spaceless_cjk_char(c) {
            if let Some(start) = open.take() {
                units.push(start..i);
            }
            units.push(i..after);
        } else if open.is_none()
            && !c.is_alphanumeric()
            && let Some(last) = units.last_mut().filter(|u| u.end == i)
        {
            // Punctuation glued to the previous unit (e.g. right after a CJK character).
            last.end = after;
        } else if open.is_none() {
            open = Some(i);
        }
    }
    if let Some(start) = open {
        units.push(start..text.len());
    }
    units
}

/// Segment `text` from measured per-unit `(start, end)` times (one per [`text_units`] range, in
/// seconds). Cuts follow [`segment_ranges`], with a [`WORD_PAUSE_BREAK_S`] silence between two
/// units counting as a pause. Segment texts are slices of `text`, so spacing and punctuation are
/// exactly the transcript's.
pub(crate) fn from_timed_units(
    text: &str,
    units: &[Range<usize>],
    times: &[(f32, f32)],
) -> Vec<Segment> {
    let n = units.len().min(times.len());
    // Every unit starts a word; the leading space makes `starts_word` say so for non-CJK units.
    let pieces: Vec<String> = units[..n]
        .iter()
        .map(|u| format!(" {}", &text[u.clone()]))
        .collect();
    let pieces: Vec<&str> = pieces.iter().map(String::as_str).collect();
    let starts: Vec<f32> = times[..n].iter().map(|t| t.0).collect();
    segment_ranges(&pieces, &starts, |i| {
        times[i].0 - times[i - 1].1 >= WORD_PAUSE_BREAK_S
    })
    .into_iter()
    .map(|r| Segment {
        speaker: None,
        start: times[r.start].0,
        end: times[r.end - 1].1.max(times[r.start].0),
        text: text[units[r.start].start..units[r.end - 1].end].to_string(),
    })
    .collect()
}

/// Pull measured unit edges out of silence: each unit is clipped to the VAD `speech` region
/// (seconds, clipped to `start..end`) it overlaps most. Cross-attention alignment stretches a word
/// over the pause before or after it, which would otherwise start a segment seconds before anyone
/// speaks. A unit touching no speech is left alone.
pub(crate) fn fit_to_speech(times: &mut [(f32, f32)], speech: &[(f32, f32)], start: f32, end: f32) {
    let regions = speech_regions(speech, start, end);
    for unit in times.iter_mut() {
        let (s, e) = *unit;
        let overlap = |r: &&(f32, f32)| e.min(r.1) - s.max(r.0);
        // `max_by` keeps the last of equals: a word is more often said after a pause than before.
        let best = regions
            .iter()
            .filter(|r| overlap(r) > 0.0)
            .max_by(|a, b| overlap(a).total_cmp(&overlap(b)));
        if let Some(&(rs, re)) = best {
            *unit = (s.max(rs), e.min(re));
        }
    }
}

/// Split `text` after sentence-ending punctuation, then cut any piece longer than `max_chars` at a
/// clause or word boundary (or a character boundary for unspaced scripts).
fn sentences(text: &str, max_chars: usize) -> Vec<&str> {
    let mut out = Vec::new();
    let mut from = 0;
    for (i, c) in text.char_indices() {
        let after = i + c.len_utf8();
        let latin_end =
            matches!(c, '.' | '!' | '?' | '…') && text[after..].starts_with(char::is_whitespace);
        if latin_end || matches!(c, '。' | '！' | '？') {
            push_bounded(&mut out, &text[from..after], max_chars);
            from = after;
        }
    }
    push_bounded(&mut out, &text[from..], max_chars);
    out
}

fn push_bounded<'a>(out: &mut Vec<&'a str>, mut piece: &'a str, max_chars: usize) {
    let max_chars = max_chars.max(1);
    loop {
        piece = piece.trim();
        if piece.is_empty() {
            return;
        }
        let Some((limit, _)) = piece.char_indices().nth(max_chars) else {
            out.push(piece);
            return;
        };
        // Prefer the last clause break, then the last space, then a hard character cut.
        let head = &piece[..limit];
        let clause = head
            .rfind([',', ';', ':', '，', '、', '；'])
            .map(|i| i + head[i..].chars().next().map_or(1, char::len_utf8))
            .filter(|&i| i * 2 >= limit);
        let cut = clause
            .or_else(|| head.rfind(char::is_whitespace).filter(|&i| i > 0))
            .unwrap_or(limit);
        out.push(piece[..cut].trim());
        piece = &piece[cut..];
    }
}

/// Map `p` seconds of cumulative speech onto the timeline through the speech `regions`.
fn speech_time_at(regions: &[(f32, f32)], p: f32) -> f32 {
    let mut acc = 0.0;
    for &(s, e) in regions {
        let len = e - s;
        if p <= acc + len {
            return s + (p - acc).max(0.0);
        }
        acc += len;
    }
    regions.last().map_or(0.0, |r| r.1)
}

/// Seconds of speech in `regions` before timeline point `t` (the inverse of [`speech_time_at`]).
fn speech_elapsed(regions: &[(f32, f32)], t: f32) -> f32 {
    regions.iter().map(|&(s, e)| (t.min(e) - s).max(0.0)).sum()
}

/// Snap each boundary guess to at most one pause, in order, never reusing a pause: the monotone
/// assignment with the least total distance, where leaving a boundary unsnapped costs [`SNAP_S`]
/// and a pause farther than that is out of reach. Greedy nearest-first fails when two boundaries
/// reach for the same pause — the earlier one takes it and pushes the later one past it.
fn assign_gaps(
    guesses: &[f32],
    gaps: &[(f32, f32)],
    distance: impl Fn(f32, (f32, f32)) -> f32,
) -> Vec<Option<usize>> {
    let (m, n) = (guesses.len(), gaps.len());
    // cost[i][j]: best total for boundaries i.. using pauses j..
    let mut cost = vec![vec![0f32; n + 1]; m + 1];
    for i in (0..m).rev() {
        cost[i][n] = SNAP_S + cost[i + 1][n];
        for j in (0..n).rev() {
            let d = distance(guesses[i], gaps[j]);
            let take = if d <= SNAP_S {
                d + cost[i + 1][j + 1]
            } else {
                f32::INFINITY
            };
            cost[i][j] = take.min(SNAP_S + cost[i + 1][j]).min(cost[i][j + 1]);
        }
    }
    let mut out = Vec::with_capacity(m);
    let (mut i, mut j) = (0, 0);
    while i < m {
        if j < n {
            let d = distance(guesses[i], gaps[j]);
            if d <= SNAP_S && cost[i][j] == d + cost[i + 1][j + 1] {
                out.push(Some(j));
                i += 1;
                j += 1;
                continue;
            }
            if cost[i][j] == cost[i][j + 1] {
                j += 1;
                continue;
            }
        }
        out.push(None);
        i += 1;
    }
    out
}

/// Clip speech regions to `[start, end]` and merge those separated by less than [`MIN_PAUSE_S`].
fn speech_regions(speech: &[(f32, f32)], start: f32, end: f32) -> Vec<(f32, f32)> {
    let mut out: Vec<(f32, f32)> = Vec::new();
    for &(s, e) in speech {
        let (s, e) = (s.max(start), e.min(end));
        if e <= s {
            continue;
        }
        match out.last_mut() {
            Some(last) if s - last.1 < MIN_PAUSE_S => last.1 = last.1.max(e),
            _ => out.push((s, e)),
        }
    }
    out
}

/// An [`estimate`] plus whether every boundary in it landed in exactly one nearby pause.
pub(crate) struct Estimate {
    pub segments: Vec<Segment>,
    /// `false` when some boundary had no pause within [`SNAP_S`] or several (ambiguous), or the
    /// span had no speech map — the caller should measure the timings instead when it can.
    pub confident: bool,
}

/// Place an untimed transcript on the speech timeline of the audio span `start..end`.
///
/// `speech` holds VAD speech regions in the same timeline (seconds). The text is split into
/// sentences; each boundary's time is estimated from its character share of the total speech time
/// (silence excluded, so a long pause doesn't skew it) and then snapped to the nearest VAD pause
/// within [`SNAP_S`], so segments start and end in silence. Single-sentence text yields one segment
/// spanning the whole span (the pre-existing behavior).
pub(crate) fn estimate(text: &str, speech: &[(f32, f32)], start: f32, end: f32) -> Estimate {
    let text = text.trim();
    let whole = |confident| Estimate {
        segments: vec![Segment {
            speaker: None,
            start,
            end,
            text: text.to_string(),
        }],
        confident,
    };
    let mut regions = speech_regions(speech, start, end);
    let mapped = !regions.is_empty();
    if !mapped {
        regions.push((start, end));
    }
    let total: f32 = regions.iter().map(|(s, e)| e - s).sum();
    let weight = |s: &str| s.chars().filter(|c| !c.is_whitespace()).count();
    let chars = weight(text);
    if total <= 0.0 || chars == 0 {
        return whole(true);
    }
    let max_chars = ((MAX_SEGMENT_S / total) * chars as f32) as usize;
    let parts = sentences(text, max_chars);
    if parts.len() <= 1 {
        return whole(true);
    }
    let gaps: Vec<(f32, f32)> = regions.windows(2).map(|w| (w[0].1, w[1].0)).collect();
    // Cumulative weight after each boundary, and its character-share time on the timeline.
    let cums: Vec<usize> = parts[..parts.len() - 1]
        .iter()
        .scan(0, |cum, part| {
            *cum += weight(part);
            Some(*cum)
        })
        .collect();
    let guesses: Vec<f32> = cums
        .iter()
        .map(|&cum| speech_time_at(&regions, total * cum as f32 / chars as f32))
        .collect();
    let distance = |t: f32, (gs, ge): (f32, f32)| (gs - t).max(t - ge).max(0.0);
    // Exactly one pause in reach of every boundary means the placement is unambiguous; none or
    // several mean the character-share guess decided it.
    let confident = mapped
        && guesses
            .iter()
            .all(|&t| gaps.iter().filter(|&&g| distance(t, g) <= SNAP_S).count() == 1);
    let snapped = assign_gaps(&guesses, &gaps, distance);

    // Boundaries left unsnapped are re-placed by character share between their snapped neighbours
    // (or the span edges), so one confident pause corrects the guesses around it.
    let anchor = |k: Option<usize>, after: bool| -> (usize, f32) {
        match k {
            None if after => (chars, total),
            None => (0, 0.0),
            Some(b) => {
                let gap = gaps[snapped[b].unwrap_or_default()];
                (
                    cums[b],
                    speech_elapsed(&regions, if after { gap.0 } else { gap.1 }),
                )
            }
        }
    };
    let mut floor = start;
    // (end of the segment before the boundary, start of the segment after it)
    let mut bounds: Vec<(f32, f32)> = Vec::with_capacity(cums.len());
    for b in 0..cums.len() {
        let (prev_end, next_start) = if let Some(j) = snapped[b] {
            gaps[j]
        } else {
            let left = (0..b).rev().find(|&k| snapped[k].is_some());
            let right = (b + 1..cums.len()).find(|&k| snapped[k].is_some());
            let (lc, ls) = anchor(left, false);
            let (rc, rs) = anchor(right, true);
            let share = (cums[b] - lc) as f32 / (rc - lc).max(1) as f32;
            let t = speech_time_at(&regions, ls + (rs - ls) * share);
            (t, t)
        };
        let (prev_end, next_start) = (prev_end.max(floor), next_start.max(floor));
        floor = next_start;
        bounds.push((prev_end, next_start));
    }

    let segments = parts
        .iter()
        .enumerate()
        .map(|(k, part)| {
            let seg_start = if k == 0 { start } else { bounds[k - 1].1 };
            let seg_end = bounds.get(k).map_or(end, |b| b.0).max(seg_start);
            Segment {
                speaker: None,
                start: seg_start,
                end: seg_end,
                text: (*part).to_string(),
            }
        })
        .collect();
    Estimate {
        segments,
        confident,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn estimate_segments(text: &str, speech: &[(f32, f32)], start: f32, end: f32) -> Vec<Segment> {
        estimate(text, speech, start, end).segments
    }

    #[test]
    fn estimate_is_confident_only_with_one_pause_in_reach_per_boundary() {
        let text = "The first sentence is here. The second one follows it.";
        assert!(estimate(text, &[(0.0, 4.0), (6.0, 10.0)], 0.0, 10.0).confident);
        // No pause at all: the boundary is a pure character-share guess.
        assert!(!estimate(text, &[(0.0, 10.0)], 0.0, 10.0).confident);
        // Two pauses within reach of the boundary: ambiguous.
        assert!(!estimate(text, &[(0.0, 4.4), (4.8, 5.2), (5.6, 10.0)], 0.0, 10.0).confident);
        // No speech map: nothing to snap to.
        assert!(!estimate(text, &[], 0.0, 10.0).confident);
        // A single sentence needs no boundary.
        assert!(estimate("Just one.", &[], 0.0, 2.0).confident);
    }

    #[test]
    fn text_units_split_words_and_cjk_characters_keeping_punctuation() {
        let text = "Hello, world. 你好。OK";
        let units: Vec<&str> = text_units(text).into_iter().map(|u| &text[u]).collect();
        assert_eq!(units, ["Hello,", "world.", "你", "好。", "OK"]);
    }

    #[test]
    fn timed_units_cut_on_sentence_end_and_word_pause() {
        let text = "Hi there. How are you?";
        let units = text_units(text);
        let times = [
            (0.0, 0.3),
            (0.35, 0.8),
            (1.5, 1.7),
            (1.75, 1.9),
            (1.95, 2.3),
        ];
        let segs = from_timed_units(text, &units, &times);
        let got: Vec<_> = segs
            .iter()
            .map(|s| (s.text.as_str(), s.start, s.end))
            .collect();
        assert_eq!(got, [("Hi there.", 0.0, 0.8), ("How are you?", 1.5, 2.3)]);
    }

    #[test]
    fn timed_units_keep_cjk_text_unspaced() {
        let text = "你好世界。今天很好";
        let units = text_units(text);
        let times: Vec<(f32, f32)> = (0..units.len())
            .map(|i| (i as f32 * 0.3, i as f32 * 0.3 + 0.25))
            .collect();
        let segs = from_timed_units(text, &units, &times);
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].text, "你好世界。");
        assert_eq!(segs[1].text, "今天很好");
    }

    fn render_join(pieces: &[&str]) -> impl FnMut(Range<usize>) -> String {
        move |r| pieces[r].concat().replace('\u{2581}', " ")
    }

    #[test]
    fn tokens_split_on_sentence_end_and_pause() {
        // "▁Hello ▁world ." at 0.0–0.8 s, "▁Next ▁one" at 1.2–1.6 s, long pause, "▁Last" at 5 s.
        let pieces = [
            "\u{2581}Hello",
            "\u{2581}world",
            ".",
            "\u{2581}Next",
            "\u{2581}one",
            "\u{2581}Last",
        ];
        let times = [0.0, 0.5, 0.8, 1.2, 1.6, 5.0];
        let segs = from_tokens(&pieces, &times, 6.0, render_join(&pieces));
        let texts: Vec<_> = segs.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(texts, ["Hello world.", "Next one", "Last"]);
        assert_eq!(segs[0].start, 0.0);
        assert!((segs[1].start - 1.1).abs() < 1e-4);
        assert!((segs[2].start - 4.9).abs() < 1e-4);
        for w in segs.windows(2) {
            assert!(w[0].end <= w[1].start, "segments overlap: {w:?}");
        }
    }

    #[test]
    fn tokens_short_sentence_joins_the_next() {
        let pieces = ["\u{2581}Yes", ".", "\u{2581}I", "\u{2581}agree"];
        let times = [0.0, 0.3, 0.6, 0.9];
        let segs = from_tokens(&pieces, &times, 2.0, render_join(&pieces));
        assert_eq!(segs.len(), 1);
    }

    #[test]
    fn tokens_unpunctuated_run_is_capped_at_word_boundaries() {
        // 30 s of words every 0.5 s with no punctuation or pause.
        let words: Vec<String> = (0..60).map(|i| format!("\u{2581}w{i}")).collect();
        let pieces: Vec<&str> = words.iter().map(String::as_str).collect();
        let times: Vec<f32> = (0..60).map(|i| i as f32 * 0.5).collect();
        let segs = from_tokens(&pieces, &times, 30.0, render_join(&pieces));
        assert!(segs.len() >= 3, "{segs:?}");
        for s in &segs {
            assert!(s.end - s.start <= MAX_SEGMENT_S + TAIL_S + 0.5, "{s:?}");
        }
    }

    #[test]
    fn tokens_do_not_split_inside_a_word() {
        // "3.5" tokenized as "▁3" "." "5": the "5" is not a word start, so no cut after ".".
        let pieces = [
            "\u{2581}It",
            "\u{2581}is",
            "\u{2581}3",
            ".",
            "5",
            "\u{2581}now",
        ];
        let times = [0.0, 0.4, 0.8, 1.0, 1.1, 1.5];
        let segs = from_tokens(&pieces, &times, 2.5, render_join(&pieces));
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].text, "It is 3.5 now");
    }

    #[test]
    fn a_contested_pause_goes_to_the_nearest_boundary() {
        let distance = |t: f32, (gs, ge): (f32, f32)| (gs - t).max(t - ge).max(0.0);
        // Greedy order would hand the pause to the first guess (1.1 s away) instead of the second.
        let snapped = assign_gaps(&[69.0, 69.8, 73.9], &[(70.1, 72.8)], distance);
        assert_eq!(snapped, vec![None, Some(0), None]);
    }

    #[test]
    fn estimate_resolves_two_boundaries_reaching_for_one_pause() {
        // 80 weighted chars over 8 s of speech: the boundaries guess 3.0 s and 4.0 s, both near
        // the one pause. The nearer (4.0) takes it; the other is re-placed between its anchors.
        let text = format!(
            "{}. {}. {}. {}.",
            "A".repeat(29),
            "B".repeat(9),
            "C".repeat(19),
            "D".repeat(19)
        );
        let est = estimate(&text, &[(0.0, 4.0), (6.0, 10.0)], 0.0, 10.0);
        let spans: Vec<(f32, f32)> = est.segments.iter().map(|s| (s.start, s.end)).collect();
        assert_eq!(spans, vec![(0.0, 3.0), (3.0, 4.0), (6.0, 8.0), (8.0, 10.0)]);
        assert!(!est.confident);
    }

    #[test]
    fn measured_units_are_pulled_out_of_pauses() {
        // Edges in a pause, a unit inside the pause, and one stretched across the whole pause
        // (mostly spoken after it).
        let mut times = vec![
            (0.5, 4.5),
            (4.5, 7.0),
            (4.2, 5.0),
            (3.8, 6.5),
            (7.0, 9.0),
            (9.0, 11.0),
        ];
        fit_to_speech(&mut times, &[(0.0, 4.0), (6.0, 10.0)], 0.0, 12.0);
        assert_eq!(
            times,
            vec![
                (0.5, 4.0),
                (6.0, 7.0),
                (4.2, 5.0),
                (6.0, 6.5),
                (7.0, 9.0),
                (9.0, 10.0)
            ]
        );
    }

    #[test]
    fn estimate_snaps_sentence_boundaries_into_pauses() {
        // Two sentences of equal length, spoken 0–4 s and 6–10 s.
        let segs = estimate_segments(
            "The first sentence is here. The second one follows it.",
            &[(0.0, 4.0), (6.0, 10.0)],
            0.0,
            10.0,
        );
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].text, "The first sentence is here.");
        assert_eq!(segs[0].end, 4.0);
        assert_eq!(segs[1].start, 6.0);
        assert_eq!(segs[1].end, 10.0);
    }

    #[test]
    fn estimate_ignores_silence_when_apportioning_time() {
        // A 10 s silence between equal sentences must not drag the boundary into the second one.
        let segs = estimate_segments(
            "Alpha beta gamma delta. Epsilon zeta eta theta.",
            &[(0.0, 3.0), (13.0, 16.0)],
            0.0,
            16.0,
        );
        assert_eq!(segs.len(), 2);
        assert_eq!((segs[0].end, segs[1].start), (3.0, 13.0));
    }

    #[test]
    fn estimate_single_sentence_spans_the_whole_chunk() {
        let segs = estimate_segments("just one sentence", &[(1.0, 2.0)], 0.0, 3.0);
        assert_eq!(segs.len(), 1);
        assert_eq!((segs[0].start, segs[0].end), (0.0, 3.0));
    }

    #[test]
    fn estimate_without_pauses_still_orders_segments() {
        let text = "One two three. Four five six. Seven eight nine. Ten eleven twelve.";
        let segs = estimate_segments(text, &[(0.0, 20.0)], 0.0, 20.0);
        assert_eq!(segs.len(), 4);
        for w in segs.windows(2) {
            assert!(w[0].start < w[1].start && w[0].end <= w[1].start, "{w:?}");
        }
        assert_eq!(segs.last().unwrap().end, 20.0);
    }

    #[test]
    fn estimate_splits_cjk_on_full_width_punctuation() {
        let segs = estimate_segments(
            "你好世界。今天天气很好。",
            &[(0.0, 2.0), (2.6, 5.0)],
            0.0,
            5.0,
        );
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].text, "你好世界。");
        assert_eq!((segs[0].end, segs[1].start), (2.0, 2.6));
    }

    #[test]
    fn long_unpunctuated_text_is_cut_on_clause_then_word() {
        let parts = sentences("aaaa bbbb, cccc dddd eeee", 12);
        assert_eq!(parts, ["aaaa bbbb,", "cccc dddd", "eeee"]);
    }
}
