//! Exit tests 2–5: folding, identifiers, phrases and prefixes, UTF-16 offsets, scope and
//! facets, cursors and pagination, hostile input, rebuild.

mod search_common;

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use folio_core::contract::{FilterFacetsRequest, Filters, Scope, SearchRequest, SearchResponse, SortOrder};
use folio_core::db::Library;
use folio_core::error::FolioError;
use folio_core::search::{self, fold};
use rusqlite::params;
use search_common::{Doc, TempLibrary, add_doc, find, folder, list, named, person, search_in};

fn slice16(s: &str, (a, b): (u32, u32)) -> String {
    String::from_utf16(&s.encode_utf16().collect::<Vec<_>>()[a as usize..b as usize]).unwrap()
}

/// The highlighted spans of the hit's excerpt.
fn marked(hit: &folio_core::contract::SearchHit) -> Vec<String> {
    hit.match_offsets.iter().map(|r| slice16(&hit.excerpt, *r)).collect()
}

fn seed(lib: &Library, docs: &[Doc]) -> Vec<String> {
    let l = lib.id().to_owned();
    lib.write(|c| Ok(docs.iter().map(|d| add_doc(c, &l, d)).collect())).unwrap()
}

fn hit_ids(res: &SearchResponse) -> Vec<String> {
    res.hits.iter().map(|h| h.document.id.clone()).collect()
}

#[test]
fn fold_handles_turkish_case_and_accents() {
    for (a, b) in [
        ("İSTANBUL", "istanbul"),
        ("ISTANBUL", "istanbul"),
        ("i\u{307}stanbul", "istanbul"), // JS toLowerCase("İ") leaves a combining dot
        ("IŞIK", "isik"),
        ("ışık", "isik"),
        ("Işık", "isik"),
        ("KİRACI", "kiraci"),
        ("kiracı", "kiraci"),
        ("ÇARŞAMBA", "carsamba"),
        ("Güneş", "gunes"),
        ("Zürich", "zurich"),
        ("Zu\u{308}rich", "zurich"), // decomposed
        ("SÖZLEŞMESİ", "sozlesmesi"),
        ("INV-2026/0031", "inv-2026/0031"), // separators kept
        ("Ğ ğ Ü Ö Ç", "g g u o c"),
    ] {
        assert_eq!(fold(a), b, "fold({a:?})");
    }
}

#[test]
fn turkish_spellings_find_each_other_and_highlight_the_original() {
    let t = TempLibrary::new();
    seed(t.lib(), &[Doc::new("Kira", &["KİRA SÖZLEŞMESİ. Işık Sokak, İstanbul. KİRACI: Selman. ılık su."])]);
    for (query, original) in [
        ("ışık", "Işık"),
        ("IŞIK", "Işık"),
        ("isik", "Işık"),
        ("Isik", "Işık"),
        ("kiracı", "KİRACI"),
        ("KİRACI", "KİRACI"),
        ("kiraci", "KİRACI"),
        ("istanbul", "İstanbul"),
        ("İSTANBUL", "İstanbul"),
        ("ISTANBUL", "İstanbul"),
        ("i\u{307}stanbul", "İstanbul"),
        ("sözleşmesi", "SÖZLEŞMESİ"),
        ("sozlesmesi", "SÖZLEŞMESİ"),
        ("ilik", "ılık"),
    ] {
        let res = find(t.lib(), query);
        assert_eq!(res.hits.len(), 1, "{query}");
        assert_eq!(marked(&res.hits[0]), [original], "{query}");
    }
}

#[test]
fn identifier_spellings_rank_the_exact_identifier_first() {
    let t = TempLibrary::new();
    let ids = seed(
        t.lib(),
        &[
            // Every token of the invoice number, never adjacent: a plain AND matches it.
            Doc::new("Decoy", &["INV report for 2026. Reference 0031 of the ledger, inv inv 2026 2026 0031 0031."]),
            Doc::new("Studio invoice", &["Invoice number INV-2026-0031, due 25 December."]),
        ],
    );
    let invoice = &ids[1];
    for q in ["INV-2026-0031", "INV20260031", "INV-2026/0031", "inv 2026 0031", "inv.2026.0031", "Inv_2026_0031"] {
        let res = find(t.lib(), q);
        assert_eq!(res.hits.first().map(|h| &h.document.id), Some(invoice), "{q}");
        assert_eq!(marked(&res.hits[0]), ["INV-2026-0031"], "{q}");
    }
    // Printed with spaces it is the same identifier.
    let l = t.lib().id().to_owned();
    t.lib().write(|c| Ok(add_doc(c, &l, &Doc::new("Copy", &["Ref: INV 2026 0031"])))).unwrap();
    assert_eq!(find(t.lib(), "INV20260031").hits.len(), 2);
    assert!(find(t.lib(), "INV-2026-0032").hits.is_empty());
    assert!(find(t.lib(), "INV20260032").hits.is_empty());
}

#[test]
fn quoted_phrases_need_adjacency_and_plain_terms_do_not() {
    let t = TempLibrary::new();
    let ids = seed(
        t.lib(),
        &[Doc::new("A", &["the deposit for security"]), Doc::new("B", &["the security deposit equals rent"])],
    );
    assert_eq!(ids_set(&find(t.lib(), "\"security deposit\"")), set(&[&ids[1]]));
    assert_eq!(ids_set(&find(t.lib(), "security deposit")), set(&[&ids[0], &ids[1]]));
    assert_eq!(ids_set(&find(t.lib(), "deposit security")), set(&[&ids[0], &ids[1]]));
    assert_eq!(ids_set(&find(t.lib(), "\"deposit security\"")), HashSet::new());
    // Punctuation inside a term only separates words; the words stay adjacent.
    assert_eq!(ids_set(&find(t.lib(), "security-deposit")), set(&[&ids[1]]));
}

fn ids_set(res: &SearchResponse) -> HashSet<String> {
    hit_ids(res).into_iter().collect()
}

fn set(ids: &[&String]) -> HashSet<String> {
    ids.iter().map(|s| s.to_string()).collect()
}

#[test]
fn prefix_matching_starts_at_three_characters_on_the_word_being_typed() {
    let t = TempLibrary::new();
    seed(t.lib(), &[Doc::new("Hearing", &["deposition hearings in de facto court"])]);
    let hits = |q: &str| find(t.lib(), q).hits.len();
    assert_eq!(hits("dep"), 1, "three characters expand");
    assert_eq!(hits("depositio"), 1);
    assert_eq!(hits("de"), 1, "two characters match only the exact word 'de'");
    assert_eq!(hits("hea"), 1);
    assert_eq!(hits("he"), 0, "two characters never expand");
    assert_eq!(hits("dep "), 0, "a finished word does not expand");
    assert_eq!(hits("\"dep\""), 0, "a quoted word does not expand");
    assert_eq!(hits("dep court"), 0, "only the last word expands");
    assert_eq!(hits("court dep"), 1);
    let res = find(t.lib(), "hear");
    assert_eq!(marked(&res.hits[0]), ["hearings"]);
}

#[test]
fn prefix_expansion_is_capped() {
    let t = TempLibrary::new();
    let words: Vec<String> =
        (0..100).map(|i| format!("zqx{}{}", (b'a' + i / 26) as char, (b'a' + i % 26) as char)).collect();
    seed(t.lib(), &words.iter().map(|w| Doc::new(w, &[&format!("word {w}")])).collect::<Vec<_>>());
    let res = find(t.lib(), "zqx");
    assert_eq!(res.total, 64, "the first 64 expansions, alphabetically");
    assert_eq!(find(t.lib(), "zqxdv").total, 1, "a longer prefix still reaches later words");
}

#[test]
fn offsets_are_utf16_ranges_into_the_excerpt_and_title() {
    let t = TempLibrary::new();
    let text = "😀 Emoji first. 👩‍👩‍👧 family. Zu\u{308}rich decomposed, Zürich composed. שלום עולם deposit (RTL). \
                مرحبا deposit. caf\u{e9} and cafe\u{301}. 👍🏽 deposit end.";
    let mut doc = Doc::new("😀 Ünïcode report", &[text]);
    doc.filename = "unicode.txt".into();
    seed(t.lib(), &[doc]);

    let res = find(t.lib(), "zurich");
    let hit = &res.hits[0];
    assert_eq!(marked(hit), ["Zu\u{308}rich", "Zürich"]);
    assert_eq!(hit.page, Some(1));

    let hit = &find(t.lib(), "deposit").hits[0];
    assert_eq!(marked(hit), ["deposit", "deposit", "deposit"]);

    let hit = &find(t.lib(), "שלום").hits[0];
    assert_eq!(marked(hit), ["שלום"]);
    let hit = &find(t.lib(), "مرحبا").hits[0];
    assert_eq!(marked(hit), ["مرحبا"]);

    let hit = &find(t.lib(), "café").hits[0];
    assert_eq!(marked(hit), ["caf\u{e9}", "cafe\u{301}"]);

    let hit = &find(t.lib(), "unicode").hits[0];
    assert_eq!(hit.title_match_offsets.iter().map(|r| slice16(&hit.document.title, *r)).collect::<Vec<_>>(), ["Ünïcode"]);
    assert_eq!(hit.title_match_offsets, [(3, 10)], "the emoji is two UTF-16 units");
    assert_eq!(hit.page, None, "metadata-only hit");
    assert!(hit.excerpt.starts_with("😀 Emoji first."), "metadata hits show the first page: {}", hit.excerpt);
}

#[test]
fn excerpts_are_plain_windows_around_the_match() {
    let t = TempLibrary::new();
    let long = format!("{} needle in the\n\n\thaystack {}", "word ".repeat(200), "tail ".repeat(200));
    seed(t.lib(), &[Doc::new("Long", &[&long, "<b>bold</b> needle &amp; \u{7}bell"])]);
    let hit = &find(t.lib(), "needle haystack").hits[0];
    assert_eq!(hit.page, Some(1));
    assert!(hit.excerpt.starts_with("… ") && hit.excerpt.ends_with(" …"), "{}", hit.excerpt);
    assert!(hit.excerpt.contains("needle in the haystack"), "whitespace collapsed: {}", hit.excerpt);
    assert_eq!(marked(hit), ["needle", "haystack"]);
    assert!(hit.excerpt.chars().count() < 260);

    let hit = &find(t.lib(), "bold").hits[0];
    assert_eq!(hit.excerpt, "<b>bold</b> needle &amp; bell", "markup is returned as text, never interpreted");
    assert_eq!(marked(hit), ["bold"]);
}

#[test]
fn best_page_and_one_hit_per_document() {
    let t = TempLibrary::new();
    let mut pages: Vec<String> = (1..=500).map(|i| format!("Page {i} mentions the deposit once.")).collect();
    pages[341] = "deposit deposit deposit: the deposit clause".into();
    let big = Doc { pages, ..Doc::new("Big binder", &[]) };
    let ids = seed(t.lib(), &[big, Doc::new("Small", &["a deposit"])]);
    let res = find(t.lib(), "deposit");
    assert_eq!(res.total, 2);
    assert_eq!(res.hits.len(), 2, "one hit per document, however many pages match");
    let big_hit = res.hits.iter().find(|h| h.document.id == ids[0]).unwrap();
    assert_eq!(big_hit.page, Some(342));
}

#[test]
fn only_the_current_revision_is_searched() {
    let t = TempLibrary::new();
    let id = seed(t.lib(), &[Doc::new("Draft", &["old wording about kittens"])]).remove(0);
    let l = t.lib().id().to_owned();
    t.lib()
        .write(|c| {
            let blob: String = c.query_row(
                "SELECT r.blob_id FROM document d JOIN revision r ON r.id = d.current_revision_id WHERE d.id = ?1",
                [&id],
                |r| r.get(0),
            )?;
            c.execute(
                "INSERT INTO revision (id, library_id, document_id, blob_id, original_filename, capture_source, page_count, created_at)
                 VALUES ('r_new', ?1, ?2, ?3, 'Draft.pdf', 'import', 1, 1)",
                params![l, id, blob],
            )?;
            c.execute("INSERT INTO page (revision_id, ordinal, text) VALUES ('r_new', 1, 'new wording about puppies')", [])?;
            c.execute("UPDATE document SET current_revision_id = 'r_new' WHERE id = ?1", [&id])?;
            Ok(())
        })
        .unwrap();
    assert!(find(t.lib(), "kittens").hits.is_empty());
    assert_eq!(find(t.lib(), "puppies").hits.len(), 1);
}

#[test]
fn trashed_documents_vanish_from_hits_counts_and_lists() {
    let t = TempLibrary::new();
    let ids = seed(t.lib(), &[Doc::new("Kept", &["deposit"]), Doc::new("Binned deposit", &["deposit"])]);
    t.lib().write(|c| Ok(c.execute("UPDATE document SET trashed_at = 1 WHERE id = ?1", [&ids[1]])?)).unwrap();

    let res = find(t.lib(), "deposit");
    assert_eq!((hit_ids(&res), res.total, res.matches_outside_scope), (vec![ids[0].clone()], 1, 0));
    let res = find(t.lib(), "binned");
    assert_eq!((res.hits.len(), res.total), (0, 0), "metadata index hides it too");

    let res = search_in(t.lib(), "deposit", Scope::Trash, Filters::default());
    assert_eq!((hit_ids(&res), res.total, res.matches_outside_scope), (vec![ids[1].clone()], 1, 1));
    assert_eq!(hit_ids(&search_in(t.lib(), "binned", Scope::Trash, Filters::default())), [ids[1].clone()]);

    let listed = |scope| search::list_documents(t.lib(), list(scope, Filters::default(), SortOrder::Title, 50)).unwrap();
    let page = listed(Scope::Library);
    assert_eq!((page.total, page.items[0].id.clone()), (1, ids[0].clone()));
    let page = listed(Scope::Trash);
    assert_eq!((page.total, page.items[0].id.clone()), (1, ids[1].clone()));
    assert!(listed(Scope::Starred).items.is_empty());
}

struct Facets {
    t: TempLibrary,
    docs: Vec<String>,
    home: String,
    apartment: String,
    work: String,
    contract: String,
    invoice: String,
    rent: String,
    signed: String,
    paid: String,
    ada: String,
    selman: String,
}

/// d0 lease (Home/Apartment, Contract, Rent+Signed, Ada+Selman, 2026-12-09)
/// d1 invoice (Work, Invoice, Paid, Selman, 2026-03 month precision)
/// d2 receipt (no folder, no category, Paid+Signed, Ada, undated, inbox, starred)
/// d3 note (Home, Contract, no tags, nobody, 2025 year precision)
fn facets() -> Facets {
    let t = TempLibrary::new();
    let l = t.lib().id().to_owned();
    let f = t
        .lib()
        .write(|c| {
            let home = folder(c, &l, "Home", None);
            let apartment = folder(c, &l, "Apartment", Some(&home));
            let work = folder(c, &l, "Work", None);
            let (contract, invoice) = (named(c, &l, "category", "Contract"), named(c, &l, "category", "Invoice"));
            let (rent, signed, paid) = (named(c, &l, "tag", "Rent"), named(c, &l, "tag", "Signed"), named(c, &l, "tag", "Paid"));
            let (ada, selman) = (person(c, &l, "Ada Kaya"), person(c, &l, "Selman Kaya"));
            let docs = vec![
                Doc {
                    date: Some(("2026-12-09".into(), "day".into())),
                    folder: Some(apartment.clone()),
                    category: Some(contract.clone()),
                    tags: vec![rent.clone(), signed.clone()],
                    people: vec![(ada.clone(), "Tenant".into()), (selman.clone(), "Tenant".into())],
                    ..Doc::new("Lease", &["shared paper"])
                },
                Doc {
                    date: Some(("2026-03-01".into(), "month".into())),
                    folder: Some(work.clone()),
                    category: Some(invoice.clone()),
                    tags: vec![paid.clone()],
                    people: vec![(selman.clone(), "Client".into())],
                    ..Doc::new("Invoice", &["shared paper"])
                },
                Doc {
                    tags: vec![paid.clone(), signed.clone()],
                    people: vec![(ada.clone(), "Buyer".into())],
                    inbox: true,
                    starred: true,
                    ..Doc::new("Receipt", &["shared paper"])
                },
                Doc {
                    date: Some(("2025-01-01".into(), "year".into())),
                    folder: Some(home.clone()),
                    category: Some(contract.clone()),
                    added_at: Some(1),
                    ..Doc::new("Note", &["shared paper"])
                },
            ]
            .iter()
            .map(|d| add_doc(c, &l, d))
            .collect();
            Ok((docs, home, apartment, work, contract, invoice, rent, signed, paid, ada, selman))
        })
        .unwrap();
    let (docs, home, apartment, work, contract, invoice, rent, signed, paid, ada, selman) = f;
    Facets { t, docs, home, apartment, work, contract, invoice, rent, signed, paid, ada, selman }
}

impl Facets {
    /// Indexes of the documents a list and a search both return.
    fn matching(&self, scope: Scope, filters: Filters) -> Vec<usize> {
        let listed = search::list_documents(self.t.lib(), list(scope.clone(), filters.clone(), SortOrder::Title, 50)).unwrap();
        let mut got: Vec<usize> =
            listed.items.iter().map(|d| self.docs.iter().position(|x| *x == d.id).unwrap()).collect();
        got.sort();
        assert_eq!(listed.total as usize, got.len());
        let res = search_in(self.t.lib(), "shared paper", scope, filters);
        let mut found: Vec<usize> = res.hits.iter().map(|h| self.docs.iter().position(|x| *x == h.document.id).unwrap()).collect();
        found.sort();
        assert_eq!(found, got, "search and list agree");
        assert_eq!(res.total as usize + res.matches_outside_scope as usize, 4, "outside-scope count adds up");
        got
    }
}

#[test]
fn scopes_and_facets_combine_or_within_and_between() {
    let f = facets();
    let none = Filters::default;
    let s = |v: &[&String]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    assert_eq!(f.matching(Scope::Library, none()), [0, 1, 2, 3]);
    assert_eq!(f.matching(Scope::Inbox, none()), [2]);
    assert_eq!(f.matching(Scope::Starred, none()), [2]);
    assert_eq!(f.matching(Scope::Recent, none()), [0, 1, 2], "added long ago is not recent");
    assert_eq!(f.matching(Scope::Folder { id: f.home.clone() }, none()), [0, 3], "subfolders included");
    assert_eq!(f.matching(Scope::Folder { id: f.apartment.clone() }, none()), [0]);
    assert_eq!(f.matching(Scope::Category { id: f.contract.clone() }, none()), [0, 3]);
    assert_eq!(f.matching(Scope::Category { id: f.invoice.clone() }, none()), [1]);
    assert_eq!(
        f.matching(Scope::Category { id: f.contract.clone() }, Filters { folder_ids: s(&[&f.apartment]), ..none() }),
        [0],
        "category scope combines with folder filter"
    );
    assert_eq!(f.matching(Scope::Person { id: f.ada.clone() }, none()), [0, 2]);

    let tags = |ids: &[&String], all| Filters { tag_ids: s(ids), match_all_tags: all, ..none() };
    assert_eq!(f.matching(Scope::Library, tags(&[&f.rent, &f.paid], false)), [0, 1, 2], "OR within a facet");
    assert_eq!(f.matching(Scope::Library, tags(&[&f.signed, &f.paid], true)), [2], "all selected");
    assert_eq!(f.matching(Scope::Library, tags(&[&f.signed, &f.rent], true)), [0]);

    let people = |ids: &[&String], all| Filters { person_ids: s(ids), match_all_people: all, ..none() };
    assert_eq!(f.matching(Scope::Library, people(&[&f.ada, &f.selman], false)), [0, 1, 2]);
    assert_eq!(f.matching(Scope::Library, people(&[&f.ada, &f.selman], true)), [0]);

    let and = Filters { tag_ids: s(&[&f.signed]), person_ids: s(&[&f.selman]), ..none() };
    assert_eq!(f.matching(Scope::Library, and), [0], "AND between facets");
    let cats = Filters { category_ids: s(&[&f.contract, &f.invoice]), ..none() };
    assert_eq!(f.matching(Scope::Library, cats), [0, 1, 3]);
    let folders = Filters { folder_ids: s(&[&f.home, &f.work]), ..none() };
    assert_eq!(f.matching(Scope::Library, folders), [0, 1, 3]);
    let in_scope = Filters { category_ids: s(&[&f.contract]), ..none() };
    assert_eq!(f.matching(Scope::Person { id: f.selman.clone() }, in_scope), [0]);

    // Dates: precision widens a date to its month or year; undated documents never match a bound.
    let dates = |from: Option<&str>, to: Option<&str>| Filters {
        date_from: from.map(Into::into),
        date_to: to.map(Into::into),
        ..none()
    };
    assert_eq!(f.matching(Scope::Library, dates(Some("2026-03-15"), None)), [0, 1], "March 2026 overlaps the 15th");
    assert_eq!(f.matching(Scope::Library, dates(None, Some("2026-02-28"))), [3]);
    assert_eq!(f.matching(Scope::Library, dates(Some("2025-06-01"), Some("2025-06-30"))), [3], "the year 2025");
    assert_eq!(f.matching(Scope::Library, dates(Some("2027-01-01"), None)), Vec::<usize>::new());

    // Unknown IDs: an error for request filters, NotFound for the scope.
    let bad = Filters { tag_ids: vec!["t_missing".into()], ..none() };
    let err = search::list_documents(f.t.lib(), list(Scope::Library, bad, SortOrder::Title, 10)).unwrap_err();
    assert_eq!(err.class(), "invalid");
    let err = search::list_documents(f.t.lib(), list(Scope::Folder { id: "f_missing".into() }, none(), SortOrder::Title, 10))
        .unwrap_err();
    assert_eq!(err.class(), "notFound");
    let bad_date = dates(Some("2026-3-1"), None);
    assert_eq!(search::list_documents(f.t.lib(), list(Scope::Library, bad_date, SortOrder::Title, 10)).unwrap_err().class(), "invalid");
}

#[test]
fn saved_views_apply_and_broken_ones_return_nothing() {
    let f = facets();
    let l = f.t.lib().id().to_owned();
    let view = |id: &str, json: String, broken: bool| {
        f.t.lib()
            .write(|c| {
                Ok(c.execute(
                    "INSERT INTO saved_view (id, library_id, name, filter_json, broken, created_at, updated_at)
                     VALUES (?1, ?2, ?1, ?3, ?4, 0, 0)",
                    params![id, l, json, broken],
                )?)
            })
            .unwrap();
        Scope::SavedView { id: id.into() }
    };
    let ok = view("v_ada", format!(r#"{{"personIds":["{}"],"categoryIds":["{}"]}}"#, f.ada, f.contract), false);
    assert_eq!(f.matching(ok.clone(), Filters::default()), [0]);
    let extra = Filters { tag_ids: vec![f.paid.clone()], ..Filters::default() };
    assert_eq!(f.matching(ok, extra), Vec::<usize>::new(), "request filters narrow the view");

    let missing = view("v_gone", r#"{"tagIds":["t_deleted"]}"#.into(), false);
    assert_eq!(f.matching(missing, Filters::default()), Vec::<usize>::new(), "never broader results");
    let broken = view("v_broken", "{}".into(), true);
    assert_eq!(f.matching(broken, Filters::default()), Vec::<usize>::new());
    let garbage = view("v_garbage", r#"{"tagIds":"nope"}"#.into(), false);
    assert_eq!(f.matching(garbage, Filters::default()), Vec::<usize>::new());
}

#[test]
fn sort_orders_put_undated_last() {
    let f = facets();
    let order = |sort| {
        search::list_documents(f.t.lib(), list(Scope::Library, Filters::default(), sort, 50))
            .unwrap()
            .items
            .iter()
            .map(|d| f.docs.iter().position(|x| *x == d.id).unwrap())
            .collect::<Vec<_>>()
    };
    assert_eq!(order(SortOrder::Newest), [0, 1, 3, 2]);
    assert_eq!(order(SortOrder::Relevance), [0, 1, 3, 2], "lists fall back to Newest");
    assert_eq!(order(SortOrder::Oldest), [3, 1, 0, 2]);
    assert_eq!(order(SortOrder::Title), [1, 0, 3, 2]);
    assert_eq!(order(SortOrder::RecentlyAdded)[3], 3);
}

#[test]
fn newest_puts_the_latest_added_first_among_undated() {
    let t = TempLibrary::new();
    // Ids are random, so without the added-at key a fresh Inbox (all undated) had no real order.
    let docs: Vec<Doc> =
        [3000, 1000, 5000, 2000, 4000].iter().map(|&at| Doc { added_at: Some(at), ..Doc::new(&format!("d{at}"), &["x"]) }).collect();
    seed(t.lib(), &docs);
    let titles = |sort| -> Vec<String> {
        search::list_documents(t.lib(), list(Scope::Library, Filters::default(), sort, 50)).unwrap().items.into_iter().map(|d| d.title).collect()
    };
    assert_eq!(titles(SortOrder::Newest), ["d5000", "d4000", "d3000", "d2000", "d1000"]);
    assert_eq!(titles(SortOrder::Oldest), ["d1000", "d2000", "d3000", "d4000", "d5000"]);
}

#[test]
fn pagination_has_no_duplicates_or_gaps_under_ties() {
    let t = TempLibrary::new();
    let docs: Vec<Doc> = (0..25)
        .map(|i| Doc {
            date: (i % 3 != 0).then(|| ("2026-01-01".to_string(), "day".to_string())),
            added_at: Some(1000),
            ..Doc::new(if i % 2 == 0 { "Same" } else { "same" }, &["tied tied tied"])
        })
        .collect();
    let all: HashSet<String> = seed(t.lib(), &docs).into_iter().collect();

    for sort in [SortOrder::Newest, SortOrder::Oldest, SortOrder::RecentlyAdded, SortOrder::Title] {
        let one_page = search::list_documents(t.lib(), list(Scope::Library, Filters::default(), sort.clone(), 100)).unwrap();
        let mut req = list(Scope::Library, Filters::default(), sort.clone(), 4);
        let mut seen = Vec::new();
        loop {
            let page = search::list_documents(t.lib(), req.clone()).unwrap();
            assert_eq!(page.total, 25);
            seen.extend(page.items.into_iter().map(|d| d.id));
            match page.next_cursor {
                Some(c) => req.cursor = Some(c),
                None => break,
            }
        }
        assert_eq!(seen, one_page.items.iter().map(|d| d.id.clone()).collect::<Vec<_>>(), "{sort:?}");
        assert_eq!(seen.iter().cloned().collect::<HashSet<_>>(), all);
    }

    for sort in [SortOrder::Relevance, SortOrder::Title] {
        let mut req = SearchRequest {
            request_id: "p".into(),
            text: "tied".into(),
            scope: Scope::Library,
            filters: Filters::default(),
            sort,
            cursor: None,
            limit: 7,
        };
        let mut seen = Vec::new();
        loop {
            let res = search::search(t.lib(), req.clone()).unwrap();
            assert_eq!(res.total, 25);
            seen.extend(hit_ids(&res));
            match res.next_cursor {
                Some(c) => req.cursor = Some(c),
                None => break,
            }
        }
        assert_eq!(seen.len(), 25);
        assert_eq!(seen.into_iter().collect::<HashSet<_>>(), all);
    }
}

#[test]
fn stale_cursors_fail_explicitly() {
    let t = TempLibrary::new();
    seed(t.lib(), &(0..5).map(|i| Doc::new(&format!("Doc {i}"), &["common words"])).collect::<Vec<_>>());
    let req = SearchRequest {
        request_id: "s".into(),
        text: "common".into(),
        scope: Scope::Library,
        filters: Filters::default(),
        sort: SortOrder::Relevance,
        cursor: None,
        limit: 2,
    };
    let cursor = search::search(t.lib(), req.clone()).unwrap().next_cursor.unwrap();
    let with = |text: &str, cursor: &str| {
        search::search(t.lib(), SearchRequest { text: text.into(), cursor: Some(cursor.into()), ..req.clone() })
    };
    assert!(with("common", &cursor).is_ok());
    let is_stale = |r: Result<SearchResponse, FolioError>| matches!(r, Err(FolioError::StaleCursor(_)));
    assert!(is_stale(with("other query", &cursor)), "cursor is tied to the query");
    assert!(is_stale(with("common", "zz-not-a-cursor")));
    assert!(is_stale(with("common", "")));

    let l = t.lib().id().to_owned();
    t.lib().write(|c| Ok(add_doc(c, &l, &Doc::new("New", &["common again"])))).unwrap();
    assert!(is_stale(with("common", &cursor)), "cursor is tied to the index generation");

    let mut lreq = list(Scope::Library, Filters::default(), SortOrder::Title, 2);
    let lcursor = search::list_documents(t.lib(), lreq.clone()).unwrap().next_cursor.unwrap();
    lreq.sort = SortOrder::Newest;
    lreq.cursor = Some(lcursor.clone());
    assert!(matches!(search::list_documents(t.lib(), lreq), Err(FolioError::StaleCursor(_))));
    let wrong_kind = search::list_documents(
        t.lib(),
        folio_core::contract::ListDocumentsRequest { cursor: Some(cursor), ..list(Scope::Library, Filters::default(), SortOrder::Title, 2) },
    );
    assert!(matches!(wrong_kind, Err(FolioError::StaleCursor(_))));
}

#[test]
fn hostile_input_is_literal_and_bounded() {
    let t = TempLibrary::new();
    seed(
        t.lib(),
        &[Doc::new("Words", &["near the deposit, title text and NOT or AND; a 'quoted' \"string\" with * stars"])],
    );
    let long_words = "deposit ".repeat(20_000);
    let long_token = "a".repeat(100_000);
    let many_quotes = "\"".repeat(10_001);
    let nested = "(".repeat(5000) + "deposit" + &")".repeat(5000);
    let inputs: Vec<&str> = vec![
        "", " ", "\"", "\"\"", "\"unbalanced deposit", "deposit\"", "*", "**", "deposit*", "*deposit", "^deposit",
        "-deposit", "+deposit", "NEAR(deposit title)", "deposit NEAR title", "NEAR", "near", "AND", "OR", "NOT",
        "deposit AND", "OR deposit", "NOT deposit", "deposit NOT title", "(", ")", "()", "title:deposit", "text:near",
        "{title text}: deposit", "- title : deposit", "col:", ":", "'; DROP TABLE page; --", "\0", "\u{301}", "😀",
        "\u{202e}tisoped", "deposit\u{0}near", "%", "_", "\\", "''", "a b c d e f g h i j k l m n o p q r s t u v w x y z",
        &long_words, &long_token, &many_quotes, &nested,
    ];
    for input in inputs {
        let started = Instant::now();
        let res = search::search(
            t.lib(),
            SearchRequest {
                request_id: "h".into(),
                text: input.into(),
                scope: Scope::Library,
                filters: Filters::default(),
                sort: SortOrder::Relevance,
                cursor: None,
                limit: 30,
            },
        );
        let shown: String = input.chars().take(40).collect();
        assert!(res.is_ok(), "{shown:?}: {:?}", res.err());
        assert!(started.elapsed() < Duration::from_secs(2), "{shown:?} took {:?}", started.elapsed());
    }
    // Operators are words, column filters are words, stars are punctuation.
    assert_eq!(find(t.lib(), "NEAR").hits.len(), 1);
    assert_eq!(find(t.lib(), "NOT or AND").hits.len(), 1);
    assert_eq!(find(t.lib(), "deposit*").hits.len(), 1);
    assert_eq!(find(t.lib(), "title:text").hits.len(), 1, "literal: 'title' followed by 'text'");
    assert!(find(t.lib(), "title:deposit").hits.is_empty(), "not a column filter");
}

#[test]
fn pending_pages_counts_unindexed_work() {
    let t = TempLibrary::new();
    let ids = seed(t.lib(), &[Doc::new("A", &["x", "y", "z"]), Doc::new("B", &["x", "y"]), Doc::new("C", &["x"])]);
    let l = t.lib().id().to_owned();
    t.lib()
        .write(|c| {
            let rev = |d: &str| -> rusqlite::Result<String> {
                c.query_row("SELECT current_revision_id FROM document WHERE id = ?1", [d], |r| r.get(0))
            };
            let job = |rev: &str, stage: &str, ordinal: i64, state: &str| {
                c.execute(
                    "INSERT INTO job (library_id, stage, revision_id, ordinal, state, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, 0, 0)",
                    params![l, stage, rev, ordinal, state],
                )
            };
            job(&rev(&ids[0])?, "extract", 0, "queued")?; // whole revision: 3 pages
            job(&rev(&ids[0])?, "ocr", 2, "queued")?; // already counted above
            job(&rev(&ids[1])?, "ocr", 2, "running")?; // one page
            job(&rev(&ids[2])?, "ocr", 1, "done")?; // finished
            Ok(())
        })
        .unwrap();
    assert_eq!(find(t.lib(), "x").pending_pages, 4);
    assert_eq!(find(t.lib(), "").pending_pages, 4, "reported even without a query");
}

#[test]
fn rebuild_restores_both_indexes_from_source_text() {
    let t = TempLibrary::new();
    let ids = seed(t.lib(), &[Doc::new("Garden lease", &["security deposit"])]);
    t.lib()
        .write(|c| {
            // Damage both indexes behind the triggers' back.
            c.execute_batch(
                "INSERT INTO page_fts(page_fts) VALUES ('delete-all');
                 INSERT INTO document_fts(document_fts) VALUES ('delete-all');",
            )?;
            Ok(())
        })
        .unwrap();
    assert!(find(t.lib(), "deposit").hits.is_empty());
    t.lib().write(|c| search::rebuild(c)).unwrap();
    assert_eq!(hit_ids(&find(t.lib(), "deposit")), ids);
    assert_eq!(hit_ids(&find(t.lib(), "garden")), ids);
    t.lib().write(|c| Ok(c.execute_batch("INSERT INTO page_fts(page_fts) VALUES ('integrity-check');")?)).unwrap();
}

#[test]
fn exclusions_and_status_filters_narrow_both_list_and_search() {
    let f = facets();
    let none = Filters::default;
    let s = |v: &[&String]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();

    // Attach a note to docs[0] so `has_notes` can be verified against both list and search.
    let lib_id = f.t.lib().id().to_owned();
    f.t.lib()
        .write(|c| {
            c.execute(
                "INSERT INTO document_note (id, library_id, document_id, body, created_at, updated_at)
                 VALUES ('n_1', ?1, ?2, 'Check renewal', 0, 0)",
                params![lib_id, f.docs[0]],
            )?;
            Ok(())
        })
        .unwrap();

    // Exclusions: excluding parent folder `home` excludes both `home` (doc 3) and subfolder `apartment` (doc 0).
    assert_eq!(f.matching(Scope::Library, Filters { exclude_folder_ids: s(&[&f.home]), ..none() }), [1, 2]);
    assert_eq!(f.matching(Scope::Library, Filters { exclude_folder_ids: s(&[&f.apartment]), ..none() }), [1, 2, 3]);
    assert_eq!(f.matching(Scope::Library, Filters { exclude_category_ids: s(&[&f.contract]), ..none() }), [1, 2]);
    assert_eq!(f.matching(Scope::Library, Filters { exclude_tag_ids: s(&[&f.paid]), ..none() }), [0, 3]);
    assert_eq!(f.matching(Scope::Library, Filters { exclude_person_ids: s(&[&f.ada]), ..none() }), [1, 3]);

    // Status & missing-metadata filters.
    assert_eq!(f.matching(Scope::Library, Filters { unfiled_only: true, ..none() }), [2]);
    assert_eq!(f.matching(Scope::Library, Filters { uncategorized_only: true, ..none() }), [2]);
    assert_eq!(f.matching(Scope::Library, Filters { undated_only: true, ..none() }), [2]);
    assert_eq!(f.matching(Scope::Library, Filters { has_notes: true, ..none() }), [0]);
    assert_eq!(f.matching(Scope::Library, Filters { starred_only: true, ..none() }), [2]);

    // Unknown excluded ID returns an invalid error.
    let bad = Filters { exclude_tag_ids: vec!["t_missing".into()], ..none() };
    let err = search::list_documents(f.t.lib(), list(Scope::Library, bad, SortOrder::Title, 10)).unwrap_err();
    assert_eq!(err.class(), "invalid");
}

#[test]
fn filter_facets_returns_scoped_cross_filtered_counts() {
    let f = facets();
    let none = Filters::default;
    let lib_id = f.t.lib().id().to_owned();
    f.t.lib()
        .write(|c| {
            c.execute(
                "INSERT INTO document_note (id, library_id, document_id, body, created_at, updated_at)
                 VALUES ('n_facets', ?1, ?2, 'Deposit note', 0, 0)",
                params![lib_id, f.docs[0]],
            )?;
            Ok(())
        })
        .unwrap();

    let to_map = |v: &[folio_core::contract::FacetCount]| -> HashMap<String, u32> {
        v.iter().map(|x| (x.id.clone(), x.count)).collect()
    };

    // Unfiltered library: folder counts roll up descendants (home = apartment + home = 2).
    let all = search::filter_facets(f.t.lib(), FilterFacetsRequest { scope: Scope::Library, filters: none() }).unwrap();
    let folder_counts = to_map(&all.folders);
    assert_eq!(folder_counts.get(&f.home), Some(&2));
    assert_eq!(folder_counts.get(&f.apartment), Some(&1));
    assert_eq!(folder_counts.get(&f.work), Some(&1));
    assert_eq!(all.unfiled_count, 1);
    assert_eq!(all.uncategorized_count, 1);
    assert_eq!(all.undated_count, 1);
    assert_eq!(all.has_notes_count, 1);
    assert_eq!(all.starred_count, 1);

    // Cross-facet narrowing: picking category = invoice narrows tags & people to doc 1, while
    // keeping sibling category counts available so the user can OR-select another category.
    let narrowed = search::filter_facets(
        f.t.lib(),
        FilterFacetsRequest {
            scope: Scope::Library,
            filters: Filters { category_ids: vec![f.invoice.clone()], ..none() },
        },
    )
    .unwrap();
    assert_eq!(to_map(&narrowed.categories).get(&f.contract), Some(&2));
    assert_eq!(to_map(&narrowed.categories).get(&f.invoice), Some(&1));
    assert_eq!(to_map(&narrowed.people), HashMap::from([(f.selman.clone(), 1)]));
    assert_eq!(to_map(&narrowed.tags), HashMap::from([(f.paid.clone(), 1)]));
    assert_eq!(narrowed.has_notes_count, 0);

    // Folder scope only counts what appears inside that folder (doc 1 in Work).
    let in_work = search::filter_facets(
        f.t.lib(),
        FilterFacetsRequest { scope: Scope::Folder { id: f.work.clone() }, filters: none() },
    )
    .unwrap();
    assert_eq!(to_map(&in_work.categories), HashMap::from([(f.invoice.clone(), 1)]));
    assert_eq!(to_map(&in_work.people), HashMap::from([(f.selman.clone(), 1)]));
    assert_eq!(to_map(&in_work.tags), HashMap::from([(f.paid.clone(), 1)]));
    assert_eq!(in_work.unfiled_count, 0);

    // `match_all_tags` narrows the tags facet itself to tags that co-occur with the selected tag.
    let match_all = search::filter_facets(
        f.t.lib(),
        FilterFacetsRequest {
            scope: Scope::Library,
            filters: Filters { tag_ids: vec![f.rent.clone()], match_all_tags: true, ..none() },
        },
    )
    .unwrap();
    assert_eq!(to_map(&match_all.tags), HashMap::from([(f.rent.clone(), 1), (f.signed.clone(), 1)]));
}
