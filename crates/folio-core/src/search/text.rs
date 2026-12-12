//! Folding, tokenizing, matching and excerpts. Tokens follow FTS5's unicode61 rules
//! (letters, digits and combining marks; everything else separates), so what the index
//! matched is what gets highlighted. Offsets stay on the original text.

use unicode_normalization::UnicodeNormalization;
use unicode_normalization::char::is_combining_mark;

/// Case- and accent-folds `text` for matching, keeping separators as they are. Turkish-aware:
/// `İ`, `I`, `ı` and `i` all fold to `i`; accents are stripped (`ş` → `s`, `ü` → `u`) and the
/// result is lower case. No stemming. Use it on both sides of a comparison.
pub fn fold(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        push_folded(c, &mut out);
    }
    out
}

fn push_folded(c: char, out: &mut String) {
    match c {
        'İ' | 'I' | 'ı' => out.push('i'),
        c if c.is_ascii() => out.push(c.to_ascii_lowercase()),
        c => {
            for d in std::iter::once(c).nfd().filter(|d| !is_combining_mark(*d)) {
                out.extend(d.to_lowercase());
            }
        }
    }
}

fn is_token_char(c: char) -> bool {
    c.is_alphanumeric() || is_combining_mark(c)
}

/// A word of the original text: byte range plus folded form.
pub(crate) struct Token {
    pub start: usize,
    pub end: usize,
    pub folded: String,
}

pub(crate) fn tokens(text: &str) -> Vec<Token> {
    let mut out = Vec::new();
    let mut start = None;
    for (i, c) in text.char_indices().chain(std::iter::once((text.len(), ' '))) {
        match (is_token_char(c), start) {
            (true, None) => start = Some(i),
            (false, Some(s)) => {
                let folded = fold(&text[s..i]);
                if !folded.is_empty() {
                    out.push(Token { start: s, end: i, folded });
                }
                start = None;
            }
            _ => {}
        }
    }
    out
}

/// A phrase of folded tokens; with `prefix`, the last token only has to start the word.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Pattern {
    pub tokens: Vec<String>,
    pub prefix: bool,
}

/// Byte ranges in the original text where any pattern matches, sorted and merged.
pub(crate) fn find(text: &str, patterns: &[Pattern]) -> Vec<(usize, usize)> {
    let toks = tokens(text);
    let mut out = Vec::new();
    for p in patterns.iter().filter(|p| !p.tokens.is_empty()) {
        let k = p.tokens.len();
        for i in 0..toks.len().saturating_sub(k - 1) {
            let hit = p.tokens.iter().enumerate().all(|(j, want)| {
                let have = &toks[i + j].folded;
                if p.prefix && j == k - 1 { have.starts_with(want.as_str()) } else { have == want }
            });
            if hit {
                out.push((toks[i].start, toks[i + k - 1].end));
            }
        }
    }
    out.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(out.len());
    for (s, e) in out {
        match merged.last_mut() {
            Some(last) if s <= last.1 => last.1 = last.1.max(e),
            _ => merged.push((s, e)),
        }
    }
    merged
}

/// Byte ranges -> zero-based half-open UTF-16 ranges into the same string.
pub(crate) fn utf16_ranges(text: &str, ranges: &[(usize, usize)]) -> Vec<(u32, u32)> {
    let at = |b: usize| text[..b].encode_utf16().count() as u32;
    ranges.iter().map(|&(s, e)| (at(s), at(e))).collect()
}

const BEFORE: usize = 60; // chars of context before the first match
const WIDTH: usize = 220; // chars of original text in an excerpt
const ELLIPSIS: char = '…';

/// A plain-text window of `text` around the first match, whitespace collapsed and control
/// characters dropped, with the matches inside it as UTF-16 ranges into the excerpt. Cuts at
/// whitespace, so grapheme clusters (emoji, combining marks) stay whole unless one "word"
/// runs longer than the window.
pub(crate) fn excerpt(text: &str, matches: &[(usize, usize)]) -> (String, Vec<(u32, u32)>) {
    let anchor = matches.first().map_or(0, |m| m.0);
    let start = window_start(text, anchor);
    let end = window_end(text, start, matches.first().map_or(start, |m| m.1));

    let mut out = String::new();
    let mut len16 = 0u32;
    // UTF-16 position in `out` of each byte offset of text[start..=end] that starts a char.
    let mut pos = vec![0u32; end - start + 1];
    if start > 0 {
        out.push(ELLIPSIS);
        out.push(' ');
        len16 += 2;
    }
    for (i, c) in text[start..end].char_indices() {
        pos[i] = len16;
        if c.is_whitespace() || c.is_control() {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
                len16 += 1;
            }
        } else {
            out.push(c);
            len16 += c.len_utf16() as u32;
        }
    }
    if out.ends_with(' ') {
        out.pop();
        len16 -= 1;
    }
    pos[end - start] = len16;
    if end < text.len() {
        out.push(' ');
        out.push(ELLIPSIS);
    }

    let offsets = matches
        .iter()
        .filter(|&&(s, e)| s < end && e > start)
        .map(|&(s, e)| (pos[s.max(start) - start], pos[e.min(end) - start]))
        .filter(|(s, e)| s < e)
        .collect();
    (out, offsets)
}

/// Up to BEFORE chars before `anchor`, moved forward to the start of a word.
fn window_start(text: &str, anchor: usize) -> usize {
    let back = text[..anchor].char_indices().rev().nth(BEFORE - 1).map_or(0, |(i, _)| i);
    if back == 0 {
        return 0;
    }
    match text[back..anchor].find(char::is_whitespace) {
        Some(ws) => back + ws,
        None => back, // one long word: start inside it, at a char boundary
    }
}

/// WIDTH chars from `start`, moved back to whitespace but never before `min_end`.
fn window_end(text: &str, start: usize, min_end: usize) -> usize {
    let Some((far, _)) = text[start..].char_indices().nth(WIDTH) else {
        return text.len();
    };
    let far = start + far;
    match text[min_end.min(far)..far].rfind(char::is_whitespace) {
        Some(ws) => min_end.min(far) + ws,
        None => far,
    }
}
