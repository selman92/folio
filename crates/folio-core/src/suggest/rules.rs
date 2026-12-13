//! The local deterministic provider: printed dates, identifiers, issuer, category keywords,
//! prior filing of the same issuer, tags and people by exact name. Nothing leaves the device.
// ponytail: built-in rules only; user-authored rules with a run history are deferred until
// these and the CLI provider are measured (plan §12).
// ponytail: preselection gates are judgement calls, not measured; calibrate them on the
// 300-document evaluation set (plan §07) when it exists.

use super::{Block, Ctx, DateClaim, Proposal, Quote, find_word, fold, lines, prefix};
use crate::contract::{DatePrecision, FieldKey, PersonLink};
use crate::db::{Library, load_documents};
use crate::error::FolioError;

pub(super) fn propose(lib: &Library, ctx: &Ctx, title_language: &str) -> Result<Proposal, FolioError> {
    let mut p = Proposal::default();
    let Some(first) = ctx.blocks.first() else { return Ok(p) };
    let quote = |page: u32, line: &str| Quote { page, text: line.chars().take(super::MAX_QUOTE_CHARS).collect() };

    // Date: the best-scored printed date, when it clearly wins.
    let date = best_date(&ctx.blocks);
    if let Some((d, page, line, true)) = &date {
        p.date = Some(DateClaim { value: d.value.clone(), precision: d.precision.clone(), quote: quote(*page, line), verified: true });
        p.preselect.push(FieldKey::Date);
    }

    // Issuer and identifier from the first page.
    let issuer = issuer(&first.text);
    if let Some((_, line)) = &issuer {
        p.evidence.push(quote(first.page, line));
    }
    let ident = identifier(&first.text);
    if let Some((_, line)) = &ident {
        p.evidence.push(quote(first.page, line));
    }

    // Category from keywords, only if the library has that category.
    let all = fold(&ctx.blocks.iter().map(|b| b.text.as_str()).collect::<Vec<_>>().join("\n"));
    let kind = KINDS
        .iter()
        .map(|k| {
            let strong: Vec<&str> = k.strong.iter().copied().filter(|w| find_word(&all, &fold(w)).is_some()).collect();
            let weak = k.weak.iter().filter(|w| find_word(&all, &fold(w)).is_some()).count();
            (k, 3 * strong.len() + weak, strong, k.weak.iter().copied().find(|w| find_word(&all, &fold(w)).is_some()))
        })
        .filter(|(_, score, _, _)| *score >= 3)
        .fold(None, |best: Option<(&Kind, usize, Vec<&str>, Option<&str>)>, k| match &best {
            Some(b) if b.1 >= k.1 => best,
            _ => Some(k),
        });
    let category = kind.as_ref().and_then(|(k, _, strong, weak)| {
        let cat = ctx.cands.categories.iter().find(|c| {
            let name = fold(&c.label);
            k.names.iter().any(|n| fold(n) == name || format!("{}s", fold(n)) == name)
        })?;
        let word = strong.first().copied().or(*weak)?;
        let (page, line) = line_with(&ctx.blocks, word)?;
        Some((cat, !strong.is_empty(), quote(page, line)))
    });
    if let Some((cat, strong, q)) = &category {
        p.category_id = Some(cat.id.clone());
        p.evidence.push(q.clone());
        if *strong {
            p.preselect.push(FieldKey::Category);
        }
    }

    // Prior filing of the same issuer wins over keywords: folder, category, shared tags.
    if let Some((name, _)) = &issuer
        && let Some(prior) = prior_filing(lib, &ctx.doc.id, name)?
    {
        if let Some(f) = prior.folder_id.filter(|f| ctx.cands.folders.iter().any(|c| &c.id == f)) {
            p.folder_id = Some(f);
            p.preselect.push(FieldKey::Folder);
        }
        if let Some(c) = prior.category_id.filter(|c| ctx.cands.categories.iter().any(|x| &x.id == c)) {
            p.category_id = Some(c);
            p.preselect.push(FieldKey::Category);
        }
        if !prior.tag_ids.is_empty() {
            p.tag_ids = prior.tag_ids;
            p.preselect.push(FieldKey::Tags);
        }
    }
    // Otherwise existing tags whose name is printed on the page (unchecked).
    if p.tag_ids.is_empty() {
        for t in &ctx.cands.tags {
            if let Some((page, line)) = line_with(&ctx.blocks, &t.label) {
                p.tag_ids.push(t.id.clone());
                p.evidence.push(quote(page, line));
            }
        }
    }

    // People by exact name or alias. Never preselected; a name shared by two people abstains.
    // (person, page, byte offset of the match, its length, line, role)
    type Hit<'a> = (&'a super::Candidate, u32, usize, usize, &'a str, Option<&'static str>);
    let mut found: Vec<Hit> = Vec::new();
    for cand in &ctx.cands.people {
        let hit = ctx.blocks.iter().find_map(|b| {
            let ls: Vec<(usize, &str)> = lines(&b.text).filter(|(_, l)| !l.is_empty()).collect();
            ls.iter().enumerate().find_map(|(i, &(start, line))| {
                let f = fold(line);
                std::iter::once(&cand.label)
                    .chain(&cand.aliases)
                    .filter_map(|n| find_word(&f, &fold(n)).map(|at| (at, fold(n).len())))
                    .max_by_key(|&(_, len)| len)
                    .map(|(at, len)| {
                        // The role label precedes the name on its line, or is the line above.
                        let above = i.checked_sub(1).map(|j| fold(ls[j].1).trim_end_matches(':').to_owned());
                        let role = ROLES
                            .iter()
                            .find(|(label, _)| {
                                find_word(&f[..at], &fold(label)).is_some() || above.as_deref() == Some(&fold(label))
                            })
                            .map(|r| r.1);
                        (b.page, start + at, len, line, role)
                    })
            })
        });
        if let Some((page, at, len, line, role)) = hit {
            found.push((cand, page, at, len, line, role));
        }
    }
    for (cand, page, at, len, line, role) in &found {
        // Same span claimed by someone else (namesakes), or inside a longer match: abstain.
        let covered = found.iter().any(|(o, op, oat, olen, _, _)| {
            o.id != cand.id && op == page && oat <= at && oat + olen >= at + len
        });
        if !covered {
            p.people.push(PersonLink { person_id: cand.id.clone(), role: role.map(str::to_owned) });
            p.evidence.push(quote(*page, line));
        }
    }

    // Title from verified fields: date · issuer · kind (+ identifier); issuer · kind when the
    // date is uncertain.
    let kind_label = category.as_ref().map(|(c, _, _)| c.label.clone()).or_else(|| {
        kind.as_ref()
            .filter(|(k, ..)| title_language == "tr" || find_word(&all, &fold(k.label)).is_some())
            .map(|(k, ..)| if title_language == "tr" { k.label_tr.to_owned() } else { k.label.to_owned() })
    });
    let subject = match (&kind_label, &ident) {
        (Some(k), Some((id, _))) if !id.contains('/') => Some(format!("{k} {id}")),
        (k, _) => k.clone(),
    };
    if issuer.is_some() || subject.is_some() {
        let date_part = p.date.as_ref().map(|d| match d.precision {
            DatePrecision::Month => d.value[..7].to_owned(),
            _ => d.value.clone(),
        });
        let parts: Vec<String> = [date_part, issuer.as_ref().map(|(n, _)| n.clone()), subject].into_iter().flatten().collect();
        if parts.len() >= 2 {
            p.title = Some(parts.join(" · "));
            p.preselect.push(FieldKey::Title);
        }
    }
    Ok(p)
}

/// First line (with its page) containing `word` as a whole word.
fn line_with<'a>(blocks: &'a [Block], word: &str) -> Option<(u32, &'a str)> {
    let w = fold(word);
    blocks.iter().find_map(|b| lines(&b.text).find(|(_, l)| find_word(&fold(l), &w).is_some()).map(|(_, l)| (b.page, l)))
}

// ---------------------------------------------------------------------------
// Kinds, roles
// ---------------------------------------------------------------------------

struct Kind {
    /// Title word when no category exists to name it.
    label: &'static str,
    label_tr: &'static str,
    /// Category names (English and Turkish) this kind files under.
    names: &'static [&'static str],
    strong: &'static [&'static str],
    weak: &'static [&'static str],
}

const KINDS: &[Kind] = &[
    Kind {
        label: "Invoice",
        label_tr: "Fatura",
        names: &["invoice", "fatura"],
        strong: &["invoice", "fatura", "faturası"],
        weak: &["invoice number", "due date", "billed to", "bill to", "vat", "kdv", "amount due"],
    },
    Kind {
        label: "Receipt",
        label_tr: "Makbuz",
        names: &["receipt", "makbuz", "fiş"],
        strong: &["receipt", "makbuz", "fiş", "fişi"],
        weak: &["store", "paid in full", "total", "cashier", "kasa", "warranty", "toplam"],
    },
    Kind {
        label: "Contract",
        label_tr: "Sözleşme",
        names: &["contract", "agreement", "sözleşme"],
        strong: &["contract", "agreement", "lease", "sözleşme", "sözleşmesi"],
        weak: &["tenant", "landlord", "kiracı", "kiraya veren", "signature", "imza", "deposit", "depozito"],
    },
    Kind {
        label: "Statement",
        label_tr: "Hesap Özeti",
        names: &["statement", "ekstre", "hesap özeti"],
        strong: &["statement", "ekstre", "hesap özeti"],
        weak: &["closing balance", "opening balance", "account holder", "balance"],
    },
    Kind {
        label: "Policy",
        label_tr: "Poliçe",
        names: &["policy", "insurance", "poliçe", "sigorta"],
        strong: &["policy", "insurance", "poliçe", "sigorta"],
        weak: &["insured", "premium", "coverage", "covered", "dependent"],
    },
    Kind {
        label: "Travel",
        label_tr: "Seyahat",
        names: &["travel", "seyahat"],
        strong: &["boarding pass", "itinerary", "flight", "uçuş"],
        weak: &["gate", "seat", "booking reference", "departure", "passenger"],
    },
    Kind {
        label: "Report",
        label_tr: "Rapor",
        names: &["report", "rapor"],
        strong: &["report", "rapor", "raporu"],
        weak: &["dividend", "annual", "outlook", "fiscal"],
    },
];

/// Label printed before a name on the same line → role.
const ROLES: &[(&str, &str)] = &[
    ("customer", "Buyer"),
    ("buyer", "Buyer"),
    ("alıcı", "Buyer"),
    ("tenant", "Tenant"),
    ("kiracı", "Tenant"),
    ("billed to", "Client"),
    ("client", "Client"),
    ("account holder", "Holder"),
    ("policyholder", "Holder"),
    ("passenger", "Passenger"),
    ("yolcu", "Passenger"),
    ("landlord", "Landlord"),
    ("kiraya veren", "Landlord"),
    ("insured", "Insured"),
];

// ---------------------------------------------------------------------------
// Issuer, identifier, prior filing
// ---------------------------------------------------------------------------

const ISSUER_LABELS: &[&str] = &["from", "issuer", "seller", "vendor", "supplier", "satıcı", "düzenleyen"];

/// The issuer printed at the top of the first page: after a `From`-style label, otherwise
/// the first short line that is not a heading, label, address or amount.
fn issuer(text: &str) -> Option<(String, &str)> {
    let ls: Vec<&str> = lines(text).map(|(_, l)| l).filter(|l| !l.is_empty()).take(40).collect();
    let labelled = ls.iter().enumerate().find_map(|(i, l)| {
        let f = fold(l);
        if ISSUER_LABELS.iter().any(|lab| fold(lab) == f) {
            return ls.get(i + 1).filter(|n| issuer_like(n)).map(|n| (n.to_string(), *n));
        }
        let rest = l.get(5..).filter(|_| f.starts_with("from "))?.trim();
        issuer_like(rest).then(|| (rest.to_owned(), *l))
    });
    labelled.or_else(|| ls.iter().take(6).find(|l| issuer_like(l)).map(|l| (l.to_string(), *l)))
}

const NON_ISSUER_HEADINGS: &[&str] = &[
    "billed to", "bill to", "to", "customer", "page", "sayfa",
    "başvuru sahibi", "başvuru", "başvuran", "kimlik bilgileri", "kişisel bilgiler",
    "genel bilgiler", "hasta bilgileri", "müşteri bilgileri", "iletişim bilgileri",
    "adres bilgileri", "rapor bilgileri", "belge bilgileri", "t.c.", "tc",
    "ad soyad", "adı soyadı", "tarih", "sayı", "konu", "ek", "not", "notlar",
    "açıklama", "özet", "imza", "gizli", "form", "belge",
    "applicant", "summary", "overview", "details", "information", "personal information",
    "confidential", "draft", "subject", "date", "address", "signature", "notes", "appendix",
];

fn issuer_like(l: &str) -> bool {
    let f = fold(l);
    (1..=4).contains(&l.split_whitespace().count())
        && l.chars().count() <= 40
        && l.chars().any(char::is_alphabetic)
        && !l.chars().any(|c| c.is_ascii_digit() || "@:/\\|<>$€£₺%".contains(c))
        && !ISSUER_LABELS.iter().chain(NON_ISSUER_HEADINGS).any(|w| fold(w) == f)
        && !KINDS.iter().flat_map(|k| k.strong).any(|w| find_word(&f, &fold(w)).is_some())
}

/// An invoice-style identifier (`INV-2026-0031`), or a code after a number/reference label.
fn identifier(text: &str) -> Option<(String, &str)> {
    lines(text).find_map(|(_, line)| {
        let words: Vec<&str> = line.split_whitespace().map(|w| w.trim_matches(|c: char| ",;:()[]#.".contains(c))).collect();
        words.iter().enumerate().find_map(|(i, w)| {
            let code = (5..=32).contains(&w.len())
                && w.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '-' || c == '/')
                && w.chars().any(|c| c.is_ascii_digit())
                && w.chars().any(|c| c.is_ascii_uppercase());
            let hyphenated = w.chars().take(2).all(|c| c.is_ascii_uppercase()) && (w.contains('-') || w.contains('/'));
            let labelled = i > 0
                && ["number", "no", "nr", "reference", "ref", "numarası"].iter().any(|lab| fold(words[i - 1]) == fold(lab));
            (code && (hyphenated || labelled)).then(|| (w.to_string(), line))
        })
    })
}

struct Prior {
    folder_id: Option<String>,
    category_id: Option<String>,
    tag_ids: Vec<String>,
}

/// Filing shared by every reviewed document whose first page names the same issuer.
fn prior_filing(lib: &Library, doc_id: &str, issuer_name: &str) -> Result<Option<Prior>, FolioError> {
    let phrase = format!("\"{}\"", issuer_name.replace('"', "\"\""));
    let docs = lib.read(|c| {
        let mut q = c.prepare(
            "SELECT d.id, p.text FROM page_fts JOIN page p ON p.id = page_fts.rowid
             JOIN document d ON d.current_revision_id = p.revision_id
             WHERE page_fts MATCH ?1 AND p.ordinal = 1 AND d.library_id = ?2 AND d.id <> ?3
               AND d.review_state = 'reviewed' AND d.trashed_at IS NULL
             LIMIT 50",
        )?;
        let rows = q.query_map((&phrase, lib.id(), doc_id), |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut ids = Vec::new();
        for row in rows {
            let (id, text) = row?;
            if issuer(prefix(&text, super::FIRST_PAGE_BYTES)).is_some_and(|(n, _)| fold(&n) == fold(issuer_name)) {
                ids.push(id);
            }
        }
        load_documents(c, &ids)
    })?;
    let Some(first) = docs.first() else { return Ok(None) };
    let same = |f: fn(&crate::contract::DocumentRecord) -> &Option<String>| {
        f(first).clone().filter(|v| docs.iter().all(|d| f(d).as_ref() == Some(v)))
    };
    Ok(Some(Prior {
        folder_id: same(|d| &d.folder_id),
        category_id: same(|d| &d.category_id),
        tag_ids: first.tag_ids.iter().filter(|t| docs.iter().all(|d| d.tag_ids.contains(t))).cloned().collect(),
    }))
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub(super) struct FoundDate {
    pub start: usize,
    pub end: usize,
    /// `YYYY-MM-DD`, day `01` for month precision.
    pub value: String,
    pub precision: DatePrecision,
}

/// Folded month names: English, Turkish, and common European full names and abbreviations.
const MONTHS: [&[&str]; 12] = [
    &["january", "jan", "ocak", "oca", "januar", "janvier", "janv", "enero", "gennaio", "janeiro", "januari"],
    &["february", "feb", "şubat", "subat", "şub", "sub", "februar", "février", "fevrier", "févr", "fevr", "febrero", "febbraio", "fevereiro", "februari"],
    &["march", "mar", "mart", "märz", "marz", "maerz", "mär", "mars", "marzo", "março", "marco", "maart"],
    &["april", "apr", "nisan", "nis", "avril", "avr", "abril", "aprile"],
    &["may", "mayis", "mayıs", "mai", "mayo", "maggio", "maio", "mei"],
    &["june", "jun", "haziran", "haz", "juni", "juin", "junio", "giugno", "junho"],
    &["july", "jul", "temmuz", "tem", "juli", "juillet", "juil", "julio", "luglio", "julho"],
    &["august", "aug", "ağustos", "agustos", "ağu", "agu", "août", "aout", "agosto", "augustus"],
    &["september", "sep", "sept", "eylül", "eylul", "eyl", "septembre", "septiembre", "setiembre", "settembre", "setembro"],
    &["october", "oct", "ekim", "eki", "oktober", "okt", "octobre", "octubre", "ottobre", "outubro"],
    &["november", "nov", "kasım", "kasim", "kas", "novembre", "noviembre", "novembro"],
    &["december", "dec", "aralık", "aralik", "ara", "dezember", "dez", "décembre", "decembre", "déc", "diciembre", "dicembre", "dezembro"],
];

fn tokenize_alnum(text: &str) -> Vec<(usize, usize)> {
    let mut tk: Vec<(usize, usize)> = Vec::new();
    for (i, c) in text.char_indices() {
        match tk.last_mut() {
            Some(t) if c.is_alphanumeric() && t.1 == i => t.1 = i + c.len_utf8(),
            _ if c.is_alphanumeric() => tk.push((i, i + c.len_utf8())),
            _ => {}
        }
    }
    tk
}

fn parse_uint(token: &str, digits: std::ops::RangeInclusive<usize>) -> Option<u32> {
    (digits.contains(&token.len()) && token.bytes().all(|b| b.is_ascii_digit()))
        .then(|| token.parse::<u32>().ok())
        .flatten()
}

fn parse_day_token(token: &str) -> Option<u32> {
    if !token.is_ascii() {
        return None;
    }
    let base = if token.len() > 2 {
        let lower_tail = &token[token.len() - 2..];
        if ["st", "nd", "rd", "th"].iter().any(|s| lower_tail.eq_ignore_ascii_case(s)) {
            &token[..token.len() - 2]
        } else {
            token
        }
    } else {
        token
    };
    parse_uint(base, 1..=2).filter(|&d| (1..=31).contains(&d))
}

fn parse_month_name(token: &str) -> Option<u32> {
    let f = fold(token);
    MONTHS.iter().position(|names| names.iter().any(|n| fold(n) == f)).map(|m| m as u32 + 1)
}

fn parse_iso_date(value: &str, precision: &DatePrecision) -> Option<(u32, u32, u32)> {
    let b = value.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y = parse_uint(&value[0..4], 4..=4)?;
    let m = parse_uint(&value[5..7], 2..=2)?;
    let d = parse_uint(&value[8..10], 2..=2)?;
    if !(1900..=2100).contains(&y) || !(1..=12).contains(&m) || !(1..=days_in(y, m)).contains(&d) {
        return None;
    }
    let precision_ok = match precision {
        DatePrecision::Year => m == 1 && d == 1,
        DatePrecision::Month => d == 1,
        DatePrecision::Day => true,
    };
    precision_ok.then_some((y, m, d))
}

pub(super) fn is_valid_date(value: &str, precision: &DatePrecision) -> bool {
    parse_iso_date(value, precision).is_some()
}

/// Dates printed in `text`: `2026-12-11`, `11.12.2026`, `11 December 2026`, `December 11,
/// 2026`, `12 DEC 2026`, `9 Aralık 2026`, and month precision `December 2026`, `2026-12`.
/// A slashed date that could be day/month or month/day is skipped.
pub(super) fn find_dates(text: &str) -> Vec<FoundDate> {
    let tk = tokenize_alnum(text);
    let s = |i: usize| &text[tk[i].0..tk[i].1];
    let sep = |i: usize| &text[tk[i].1..tk[i + 1].0];
    let num_sep = |i: usize| -> Option<&str> {
        let g = sep(i);
        if g.len() <= 3 && !g.contains('\n') && !g.contains('\r') {
            let t = g.trim();
            if [".", "/", "-"].contains(&t) {
                return Some(t);
            }
        }
        None
    };
    let short = |i: usize| {
        let g = sep(i);
        !g.is_empty() && g.len() <= 3 && g.chars().all(|c| " .,-\t".contains(c))
    };
    let num = |i: usize, digits: std::ops::RangeInclusive<usize>| parse_uint(s(i), digits);
    let month = |i: usize| parse_month_name(s(i));

    let mut out = Vec::new();
    let mut i = 0;
    while i < tk.len() {
        let has = |n: usize| i + n < tk.len();
        // (tokens consumed, year, month, day)
        let found: Option<(usize, u32, u32, Option<u32>)> = (|| {
            if has(2) {
                if let (Some(a), Some(b), Some(c)) = (num(i, 1..=4), num(i + 1, 1..=2), num(i + 2, 1..=4))
                    && let Some(g) = num_sep(i)
                    && Some(g) == num_sep(i + 1)
                {
                    if s(i).len() == 4 && s(i + 2).len() <= 2 {
                        return Some((3, a, b, Some(c)));
                    }
                    if s(i).len() <= 2 && s(i + 2).len() == 4 && !(g == "/" && a <= 12 && b <= 12 && a != b) {
                        return Some((3, c, b, Some(a)));
                    }
                }
                if let (Some(d), Some(m), Some(y)) = (parse_day_token(s(i)), month(i + 1), num(i + 2, 4..=4))
                    && short(i)
                    && short(i + 1)
                {
                    return Some((3, y, m, Some(d)));
                }
                if let (Some(m), Some(d), Some(y)) = (month(i), parse_day_token(s(i + 1)), num(i + 2, 4..=4))
                    && short(i)
                    && short(i + 1)
                {
                    return Some((3, y, m, Some(d)));
                }
                if let (Some(y), Some(m), Some(d)) = (num(i, 4..=4), month(i + 1), parse_day_token(s(i + 2)))
                    && short(i)
                    && short(i + 1)
                {
                    return Some((3, y, m, Some(d)));
                }
            }
            if has(1) {
                if let (Some(m), Some(y)) = (month(i), num(i + 1, 4..=4))
                    && short(i)
                {
                    return Some((2, y, m, None));
                }
                if let (Some(y), Some(m)) = (num(i, 4..=4), num(i + 1, 2..=2))
                    && sep(i) == "-"
                    && !(has(2) && sep(i + 1) == "-")
                {
                    return Some((2, y, m, None));
                }
            }
            None
        })();
        match found.filter(|&(_, y, m, d)| (1900..=2100).contains(&y) && (1..=12).contains(&m) && d.is_none_or(|d| d >= 1 && d <= days_in(y, m))) {
            Some((n, y, m, d)) => {
                out.push(FoundDate {
                    start: tk[i].0,
                    end: tk[i + n - 1].1,
                    value: format!("{y:04}-{m:02}-{:02}", d.unwrap_or(1)),
                    precision: if d.is_some() { DatePrecision::Day } else { DatePrecision::Month },
                });
                i += n;
            }
            None => i += 1,
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum QuoteDateCheck {
    Confirmed,
    Contradicted,
    Unparsed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum YearMatch {
    Full(u32),
    TwoDigit(u32),
}

#[derive(Debug, Clone, Copy)]
struct QuoteDateCandidate {
    year: YearMatch,
    month: u32,
    day: Option<u32>,
}

fn push_cjk_dates(text: &str, out: &mut Vec<QuoteDateCandidate>) {
    for (idx, sep) in text.char_indices().filter(|&(_, c)| c == '年' || c == '년') {
        let before = &text[..idx];
        let y_bytes = before
            .bytes()
            .rev()
            .take_while(|b| b.is_ascii_digit())
            .count();
        if y_bytes != 4 {
            continue;
        }
        let y_start = idx - y_bytes;
        let Some(y) = parse_uint(&text[y_start..idx], 4..=4).filter(|y| (1900..=2100).contains(y)) else {
            continue;
        };
        let after_y = text[idx + sep.len_utf8()..].trim_start_matches([' ', '\t']);
        let m_len = after_y.bytes().take_while(|b| b.is_ascii_digit()).count();
        let Some(m) = parse_uint(&after_y[..m_len], 1..=2).filter(|m| (1..=12).contains(m)) else {
            continue;
        };
        let rest_m = &after_y[m_len..];
        let Some(m_sep) = rest_m.chars().next().filter(|&c| c == '月' || c == '월') else {
            continue;
        };
        let after_m = rest_m[m_sep.len_utf8()..].trim_start_matches([' ', '\t']);
        let d_len = after_m.bytes().take_while(|b| b.is_ascii_digit()).count();
        let day = if (1..=2).contains(&d_len)
            && after_m[d_len..].chars().next().is_some_and(|c| c == '日' || c == '일')
        {
            parse_uint(&after_m[..d_len], 1..=2).filter(|&d| (1..=days_in(y, m)).contains(&d))
        } else {
            None
        };
        out.push(QuoteDateCandidate { year: YearMatch::Full(y), month: m, day });
    }
}

/// Checks whether `value` (with `precision`) is printed in `text`.
/// Unlike `find_dates`, accepts ambiguous `DD/MM` vs `MM/DD`, 2-digit years, compact `YYYYMMDD`,
/// CJK dates, and spaces around separators so valid AI dates are confirmed rather than rejected.
pub(super) fn check_quote_date(text: &str, value: &str, precision: &DatePrecision) -> QuoteDateCheck {
    let Some((target_y, target_m, target_d)) = parse_iso_date(value, precision) else {
        return QuoteDateCheck::Contradicted;
    };

    let tk = tokenize_alnum(text);
    let s = |i: usize| &text[tk[i].0..tk[i].1];
    let sep = |i: usize| &text[tk[i].1..tk[i + 1].0];
    let num_sep = |i: usize| -> Option<&str> {
        let g = sep(i);
        if g.len() <= 3 && !g.contains('\n') && !g.contains('\r') {
            let t = g.trim();
            if [".", "/", "-"].contains(&t) {
                return Some(t);
            }
        }
        None
    };
    let text_sep = |i: usize| {
        let g = sep(i);
        !g.is_empty() && g.len() <= 4 && g.chars().all(|c| " .,-'\u{2019}\t".contains(c))
    };
    let year_tok = |i: usize| -> Option<YearMatch> {
        if let Some(y) = parse_uint(s(i), 4..=4).filter(|y| (1900..=2100).contains(y)) {
            Some(YearMatch::Full(y))
        } else {
            parse_uint(s(i), 2..=2).map(YearMatch::TwoDigit)
        }
    };

    let mut cands = Vec::new();
    push_cjk_dates(text, &mut cands);

    let push_cand = |cands: &mut Vec<QuoteDateCandidate>, year: YearMatch, m: u32, d: Option<u32>| {
        if !(1..=12).contains(&m) {
            return;
        }
        let day_ok = d.is_none_or(|day| {
            let max_d = match year {
                YearMatch::Full(y) => days_in(y, m),
                YearMatch::TwoDigit(_) => 31,
            };
            (1..=max_d).contains(&day)
        });
        if day_ok {
            cands.push(QuoteDateCandidate { year, month: m, day: d });
        }
    };

    for i in 0..tk.len() {
        let has = |n: usize| i + n < tk.len();
        if let Some(raw) = Some(s(i)).filter(|t| t.len() == 8 && t.bytes().all(|b| b.is_ascii_digit()))
            && let (Some(y), Some(m), Some(d)) = (
                parse_uint(&raw[0..4], 4..=4).filter(|y| (1900..=2100).contains(y)),
                parse_uint(&raw[4..6], 2..=2),
                parse_uint(&raw[6..8], 2..=2),
            )
        {
            push_cand(&mut cands, YearMatch::Full(y), m, Some(d));
        }

        if has(2)
            && let Some(g) = num_sep(i)
            && Some(g) == num_sep(i + 1)
        {
            if let (Some(y), Some(m), Some(d)) =
                (parse_uint(s(i), 4..=4).filter(|y| (1900..=2100).contains(y)), parse_uint(s(i + 1), 1..=2), parse_uint(s(i + 2), 1..=2))
            {
                push_cand(&mut cands, YearMatch::Full(y), m, Some(d));
            }
            if let (Some(a), Some(b), Some(y)) =
                (parse_uint(s(i), 1..=2), parse_uint(s(i + 1), 1..=2), parse_uint(s(i + 2), 4..=4).filter(|y| (1900..=2100).contains(y)))
            {
                push_cand(&mut cands, YearMatch::Full(y), b, Some(a));
                push_cand(&mut cands, YearMatch::Full(y), a, Some(b));
            }
            if let (Some(a), Some(b), Some(yy)) = (parse_uint(s(i), 1..=2), parse_uint(s(i + 1), 1..=2), parse_uint(s(i + 2), 2..=2)) {
                push_cand(&mut cands, YearMatch::TwoDigit(yy), b, Some(a));
                push_cand(&mut cands, YearMatch::TwoDigit(yy), a, Some(b));
            }
            if let (Some(yy), Some(m), Some(d)) = (parse_uint(s(i), 2..=2), parse_uint(s(i + 1), 1..=2), parse_uint(s(i + 2), 1..=2)) {
                push_cand(&mut cands, YearMatch::TwoDigit(yy), m, Some(d));
            }
        }

        if has(2) && text_sep(i) && text_sep(i + 1) {
            if let (Some(d), Some(m), Some(y)) = (parse_day_token(s(i)), parse_month_name(s(i + 1)), year_tok(i + 2)) {
                push_cand(&mut cands, y, m, Some(d));
            }
            if let (Some(m), Some(d), Some(y)) = (parse_month_name(s(i)), parse_day_token(s(i + 1)), year_tok(i + 2)) {
                push_cand(&mut cands, y, m, Some(d));
            }
            if let (Some(y), Some(m), Some(d)) =
                (parse_uint(s(i), 4..=4).filter(|y| (1900..=2100).contains(y)), parse_month_name(s(i + 1)), parse_day_token(s(i + 2)))
            {
                push_cand(&mut cands, YearMatch::Full(y), m, Some(d));
            }
        }

        if has(1) {
            if let (Some(m), Some(y)) = (parse_month_name(s(i)), year_tok(i + 1))
                && text_sep(i)
            {
                let followed_by_full_year = matches!(y, YearMatch::TwoDigit(_))
                    && has(2)
                    && text_sep(i + 1)
                    && parse_uint(s(i + 2), 4..=4).is_some_and(|yr| (1900..=2100).contains(&yr));
                if !followed_by_full_year {
                    push_cand(&mut cands, y, m, None);
                }
            }
            if let Some(g) = num_sep(i) {
                let prev_same = i > 0 && num_sep(i - 1) == Some(g);
                let next_same = has(2) && num_sep(i + 1) == Some(g);
                if !prev_same && !next_same {
                    if let (Some(y), Some(m)) = (parse_uint(s(i), 4..=4).filter(|y| (1900..=2100).contains(y)), parse_uint(s(i + 1), 1..=2)) {
                        push_cand(&mut cands, YearMatch::Full(y), m, None);
                    }
                    if let (Some(m), Some(y)) = (parse_uint(s(i), 1..=2), parse_uint(s(i + 1), 4..=4).filter(|y| (1900..=2100).contains(y))) {
                        push_cand(&mut cands, YearMatch::Full(y), m, None);
                    }
                }
            }
        }
    }

    let year_matches = |ym: YearMatch| match ym {
        YearMatch::Full(y) => y == target_y,
        YearMatch::TwoDigit(yy) => yy == target_y % 100,
    };

    let confirmed = match precision {
        DatePrecision::Year => {
            (0..tk.len()).any(|i| parse_uint(s(i), 4..=4) == Some(target_y))
                || cands.iter().any(|c| c.year == YearMatch::Full(target_y))
        }
        DatePrecision::Month => cands.iter().any(|c| year_matches(c.year) && c.month == target_m),
        DatePrecision::Day => cands.iter().any(|c| year_matches(c.year) && c.month == target_m && c.day == Some(target_d)),
    };
    if confirmed {
        return QuoteDateCheck::Confirmed;
    }

    let has_full_other = cands.iter().any(|c| matches!(c.year, YearMatch::Full(_))) || !find_dates(text).is_empty();
    if has_full_other {
        QuoteDateCheck::Contradicted
    } else {
        QuoteDateCheck::Unparsed
    }
}

fn days_in(y: u32, m: u32) -> u32 {
    match m {
        4 | 6 | 9 | 11 => 30,
        2 if y.is_multiple_of(4) && (!y.is_multiple_of(100) || y.is_multiple_of(400)) => 29,
        2 => 28,
        _ => 31,
    }
}

const DATE_LABELS: &[&str] = &["date", "dated", "issued", "tarih", "tarihi"];
const ISSUE_LABELS: &[&str] = &["issue", "invoice", "fatura", "düzenleme"];
/// Words that mark a date as something other than the document's own date.
const NOT_DOC_DATE: &[&str] =
    &["due", "begins", "begin", "starts", "ends", "expires", "until", "valid", "başlar", "biter", "vade", "son", "geçerli"];

/// The document's date: labelled dates win, due/start/end dates lose, earlier wins ties.
/// `certain` when no differently-valued date scores as well. `None` when only negatively
/// marked dates are printed.
fn best_date(blocks: &[Block]) -> Option<(FoundDate, u32, &str, bool)> {
    let mut all: Vec<(i32, FoundDate, u32, &str)> = Vec::new();
    for b in blocks {
        for (_, line) in lines(&b.text) {
            for d in find_dates(line) {
                let (before, after) = (fold(&line[..d.start]), fold(&line[d.end..]));
                let any = |s: &str, words: &[&str]| words.iter().any(|w| find_word(s, &fold(w)).is_some());
                let score = i32::from(any(&before, DATE_LABELS)) + i32::from(any(&before, ISSUE_LABELS))
                    - 3 * i32::from(any(&before, NOT_DOC_DATE) || any(&after, NOT_DOC_DATE));
                all.push((score, d, b.page, line));
            }
        }
    }
    let best = all.iter().enumerate().max_by_key(|(i, x)| (x.0, std::cmp::Reverse(*i))).map(|(_, x)| x)?;
    if best.0 < 0 {
        return None;
    }
    let certain = !all.iter().any(|x| x.0 == best.0 && x.1.value != best.1.value);
    Some((best.1.clone(), best.2, best.3, certain))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_dates_in_english_turkish_and_numeric_forms() {
        let v = |t: &str| find_dates(t).into_iter().map(|d| (d.value, d.precision)).collect::<Vec<_>>();
        let day = |s: &str| (s.to_owned(), DatePrecision::Day);
        assert_eq!(v("Issue date 11 December 2026"), [day("2026-12-11")]);
        assert_eq!(v("12 DEC 2026 16:42"), [day("2026-12-12")]);
        assert_eq!(v("İstanbul, 9 Aralık 2026"), [day("2026-12-09")]);
        assert_eq!(v("1 OCAK 2027 tarihinde"), [day("2027-01-01")]);
        assert_eq!(v("December 11, 2026 and 2026-12-05"), [day("2026-12-11"), day("2026-12-05")]);
        assert_eq!(v("Tarih: 09.12.2026"), [day("2026-12-09")]);
        assert_eq!(v("statement for Aralık 2026"), [("2026-12-01".to_owned(), DatePrecision::Month)]);
        assert_eq!(v("03/04/2026 INV-2026-0031 $1,850.00 18.500 TL 8002034320 16:42"), []);
        // An impossible day keeps only what is certain: the month.
        assert_eq!(v("31 February 2026"), [("2026-02-01".to_owned(), DatePrecision::Month)]);
        assert_eq!(v("25/12/2026"), [day("2026-12-25")]);
        // New forms: Turkish 3-letter months, ordinals, OCR spaces, European months.
        assert_eq!(v("10 Eyl 2026"), [day("2026-09-10")]);
        assert_eq!(v("September 10th, 2026"), [day("2026-09-10")]);
        assert_eq!(v("10 . 09 . 2026"), [day("2026-09-10")]);
        assert_eq!(v("10 septembre 2026"), [day("2026-09-10")]);
        assert_eq!(v("2026 Eylül 10"), [day("2026-09-10")]);
    }

    #[test]
    fn quote_date_checker_confirms_ambiguous_and_unusual_formats_and_detects_contradictions() {
        assert_eq!(check_quote_date("Date: 09/10/2026", "2026-09-10", &DatePrecision::Day), QuoteDateCheck::Confirmed);
        assert_eq!(check_quote_date("Date: 10/09/2026", "2026-09-10", &DatePrecision::Day), QuoteDateCheck::Confirmed);
        assert_eq!(check_quote_date("09-10-2026", "2026-09-10", &DatePrecision::Day), QuoteDateCheck::Confirmed);
        assert_eq!(check_quote_date("10/09/26", "2026-09-10", &DatePrecision::Day), QuoteDateCheck::Confirmed);
        assert_eq!(check_quote_date("Sep 10, '26", "2026-09-10", &DatePrecision::Day), QuoteDateCheck::Confirmed);
        assert_eq!(check_quote_date("Issued 20260910", "2026-09-10", &DatePrecision::Day), QuoteDateCheck::Confirmed);
        assert_eq!(check_quote_date("2026年9月10日", "2026-09-10", &DatePrecision::Day), QuoteDateCheck::Confirmed);
        assert_eq!(check_quote_date("09/2026", "2026-09-01", &DatePrecision::Month), QuoteDateCheck::Confirmed);
        assert_eq!(check_quote_date("Annual Report 2026", "2026-01-01", &DatePrecision::Year), QuoteDateCheck::Confirmed);
        assert_eq!(check_quote_date("Date: 10.09.2O26", "2026-09-10", &DatePrecision::Day), QuoteDateCheck::Unparsed);
        assert_eq!(check_quote_date("12 DEC 2026 16:42", "2026-11-30", &DatePrecision::Day), QuoteDateCheck::Contradicted);
    }
}
