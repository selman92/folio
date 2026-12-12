//! Exit test 1: every query in fixtures/known-answers.json, with its stated pass semantics.

mod search_common;

use search_common::{TempLibrary, find, fixtures_dir, read_json, seed_fixtures};

#[test]
fn known_answer_queries_pass() {
    let t = TempLibrary::new();
    seed_fixtures(t.lib());
    let answers = read_json(fixtures_dir().join("known-answers.json"));

    let mut failures = Vec::new();
    let queries = answers["queries"].as_array().unwrap();
    for q in queries {
        let query = q["query"].as_str().unwrap();
        let expect_file = q["expectFile"].as_str();
        let expect_page = q["expectPage"].as_u64().map(|p| p as u32);
        let identifier = q["kind"] == "identifier";

        let res = find(t.lib(), query);
        let top: Vec<(&str, Option<u32>)> =
            res.hits.iter().take(5).map(|h| (h.document.original_filename.as_str(), h.page)).collect();
        let verdict = match expect_file {
            None if res.hits.is_empty() => Ok(()),
            None => Err("expected no results".to_string()),
            Some(file) => match top.iter().position(|(f, _)| *f == file) {
                None => Err(format!("{file} not in the first five")),
                Some(i) if identifier && i > 0 => Err(format!("identifier ranked {} instead of first", i + 1)),
                Some(i) if top[i].1 != expect_page => Err(format!("best page {:?}, expected {expect_page:?}", top[i].1)),
                Some(_) => Ok(()),
            },
        };
        println!("{:<6} {query:<30} -> {top:?}", if verdict.is_ok() { "pass" } else { "FAIL" });
        if let Err(why) = verdict {
            failures.push(format!("{query:?}: {why}; got {top:?}"));
        }
    }
    println!("{} of {} known-answer queries pass", queries.len() - failures.len(), queries.len());
    assert!(failures.is_empty(), "known-answer failures:\n{}", failures.join("\n"));
}
