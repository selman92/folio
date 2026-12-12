//! The known-answer suite (`fixtures/known-answers.json`) against the whole fixture corpus
//! imported through the real pipeline: import, PDFium extraction, OCR, indexing, search.
//! Pass semantics are the file's own `semantics`; every failure is reported with what came
//! back instead. Run with `--nocapture` for the per-query table and timings.

mod e2e_common;

use std::collections::HashMap;
use std::time::Instant;

use e2e_common::*;
use folio_core::contract::DuplicatePolicy;
use serde_json::Value;

fn load(name: &str) -> Value {
    serde_json::from_slice(&std::fs::read(fixture(name)).unwrap()).unwrap()
}

#[test]
fn known_answer_queries_pass_on_real_extraction() {
    let tmp = TempDir::new("known");
    let lib = open(&tmp.path("library"));

    // The corpus is what the manifest lists (not the generator sources under fixtures/src).
    let manifest = load("manifest.json");
    let files: Vec<_> = manifest["files"].as_array().unwrap().iter().map(|f| fixture(f["file"].as_str().unwrap())).collect();
    let started = Instant::now();
    // Keep separate: the byte-identical lease copy is its own record, as `alsoMatch` expects.
    let receipt = import(&lib, &files, DuplicatePolicy::KeepSeparate);
    let imported = started.elapsed();
    let jobs = drain(&lib);
    println!(
        "imported {} documents ({} skipped) in {imported:?}; {jobs} jobs in {:?}",
        receipt.document_ids.len(),
        receipt.skipped.len(),
        started.elapsed() - imported
    );

    let answers = load("known-answers.json");
    let mut failures = Vec::new();
    let mut slowest = 0u128;
    let queries = answers["queries"].as_array().unwrap();
    for q in queries {
        let text = q["query"].as_str().unwrap();
        let expect_file = q["expectFile"].as_str();
        let expect_page = q["expectPage"].as_u64().map(|p| p as u32);
        let kind = q["kind"].as_str().unwrap();

        let t = Instant::now();
        let res = search(&lib, text);
        slowest = slowest.max(t.elapsed().as_millis());
        let top: Vec<(String, Option<u32>)> =
            res.hits.iter().map(|h| (h.document.original_filename.clone(), h.page)).collect();
        let shown = top.iter().take(5).map(|(f, p)| format!("{f}@{p:?}")).collect::<Vec<_>>().join(", ");

        let verdict = match expect_file {
            None if res.hits.is_empty() => Ok(()),
            None => Err(format!("expected no results, got {} ({shown})", res.hits.len())),
            Some(file) => {
                let rank = top.iter().position(|(f, _)| f == file);
                let page = rank.map(|i| top[i].1);
                match rank {
                    None => Err(format!("{file} not returned; top: [{shown}]")),
                    Some(r) if kind == "identifier" && r != 0 => Err(format!("{file} ranked {} (identifier needs first); top: [{shown}]", r + 1)),
                    Some(r) if r >= 5 => Err(format!("{file} ranked {}; top: [{shown}]", r + 1)),
                    Some(_) if page != Some(expect_page) => {
                        Err(format!("{file} found but best page {:?}, expected {expect_page:?}", page.flatten()))
                    }
                    Some(_) => Ok(()),
                }
            }
        };
        println!("{:4} {text:30} {}", if verdict.is_ok() { "ok" } else { "FAIL" }, verdict.as_ref().err().map_or("", String::as_str));
        if let Err(cause) = verdict {
            failures.push(format!("{text:?} ({kind}): {cause}"));
        }
    }
    println!("{} of {} queries pass; slowest search {slowest} ms", queries.len() - failures.len(), queries.len());

    // Why OCR-dependent queries fail is usually extraction, not search: show each document's state.
    if !failures.is_empty() {
        let state: HashMap<String, (u32, Vec<_>)> = receipt
            .document_ids
            .iter()
            .map(|d| {
                let r = folio_core::catalog::get_document(&lib, d).unwrap();
                (r.original_filename, (r.page_count, r.flags))
            })
            .collect();
        println!("document states: {state:#?}");
    }
    assert!(failures.is_empty(), "{} known-answer failures:\n{}", failures.len(), failures.join("\n"));
}
