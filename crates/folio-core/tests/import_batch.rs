//! Track A import: the fixture corpus, duplicate policies, idempotency and inspection rules.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use folio_core::contract::{DuplicatePolicy, ImportBatchRequest, ImportPreviewRequest, ReviewState, SkipReason};
use folio_core::db::{Library, load_documents, new_id};
use folio_core::{import, store};

struct TempLibrary {
    lib: Option<Library>,
    dir: PathBuf,
}

impl TempLibrary {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(new_id("folio-test"));
        Self { lib: Some(Library::open(&dir).unwrap()), dir }
    }
    fn lib(&self) -> &Library {
        self.lib.as_ref().unwrap()
    }
}

impl Drop for TempLibrary {
    fn drop(&mut self) {
        self.lib.take();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap().join("fixtures")
}

fn request(paths: &[&Path], keep_subfolders: bool, on_duplicate: DuplicatePolicy, key: &str) -> ImportBatchRequest {
    ImportBatchRequest {
        paths: paths.iter().map(|p| p.to_string_lossy().into_owned()).collect(),
        keep_subfolders,
        target_folder_id: None,
        on_duplicate,
        idempotency_key: key.into(),
    }
}

/// Every file under `dir` with its bytes and modification time.
fn snapshot(dir: &Path) -> BTreeMap<PathBuf, (Vec<u8>, SystemTime)> {
    let mut out = BTreeMap::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            out.extend(snapshot(&path));
        } else {
            let modified = fs::metadata(&path).unwrap().modified().unwrap();
            out.insert(path.clone(), (fs::read(&path).unwrap(), modified));
        }
    }
    out
}

fn count(lib: &Library, sql: &str) -> i64 {
    lib.read(|c| Ok(c.query_row(sql, [], |r| r.get(0))?)).unwrap()
}

fn blob_files(lib: &Library) -> usize {
    let dir = lib.root().join("blobs");
    fs::read_dir(dir).map_or(0, |fans| fans.map(|f| fs::read_dir(f.unwrap().path()).unwrap().count()).sum())
}

#[test]
fn fixture_corpus_imports_byte_identical_and_leaves_sources_alone() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let dir = fixtures();
    let before = snapshot(&dir);

    let receipt = import::import_batch(lib, request(&[&dir], true, DuplicatePolicy::KeepSeparate, "corpus")).unwrap();
    assert_eq!(snapshot(&dir), before, "a source file changed");

    let skipped: Vec<(&str, &SkipReason)> = receipt
        .skipped
        .iter()
        .map(|s| (Path::new(&s.path).file_name().unwrap().to_str().unwrap(), &s.reason))
        .collect();
    assert!(skipped.contains(&("empty.pdf", &SkipReason::Empty)), "{skipped:?}");
    assert!(skipped.contains(&(".gitattributes", &SkipReason::Hidden)), "{skipped:?}");
    assert_eq!(skipped.len(), 2, "{skipped:?}");

    // Every other file is a document whose managed bytes equal the source.
    let docs = lib.read(|c| load_documents(c, &receipt.document_ids)).unwrap();
    assert_eq!(docs.len(), before.len() - 2);
    let by_name: BTreeMap<String, &Vec<u8>> =
        before.iter().map(|(p, (bytes, _))| (p.file_name().unwrap().to_string_lossy().into_owned(), bytes)).collect();
    for doc in &docs {
        let stored = fs::read(store::blob_path(lib, &doc.revision_id).unwrap()).unwrap();
        assert!(&stored == by_name[&doc.original_filename], "{} differs", doc.original_filename);
        assert_eq!(doc.review_state, ReviewState::Inbox);
        assert_eq!(doc.title, Path::new(&doc.original_filename).file_stem().unwrap().to_str().unwrap());
    }
    let doc = |name: &str| docs.iter().find(|d| d.original_filename == name).unwrap();

    // Format comes from the bytes; unknown and broken files are kept.
    assert_eq!(doc("broken.pdf").media_type, "application/pdf");
    assert_eq!(doc("unknown.xyz").media_type, "application/octet-stream");
    assert_eq!(doc("IMG_4821.jpg").media_type, "image/jpeg");
    assert_eq!(doc("kira_sozlesmesi_tarama.png").media_type, "image/png");
    assert_eq!(doc("notes_cp1254.txt").media_type, "text/plain");
    assert_eq!(doc("notes.md").media_type, "text/markdown");

    // Unknown formats get no jobs but are findable by metadata right away.
    let unknown = doc("unknown.xyz");
    let (jobs, hit): (i64, String) = lib
        .read(|c| {
            Ok((
                c.query_row("SELECT count(*) FROM job WHERE revision_id = ?1", [&unknown.revision_id], |r| r.get(0))?,
                c.query_row("SELECT document_id FROM document_fts WHERE document_fts MATCH 'xyz'", [], |r| r.get(0))?,
            ))
        })
        .unwrap();
    assert_eq!((jobs, hit.as_str()), (0, unknown.id.as_str()));
    let pdf_jobs: Vec<(String, i64)> = lib
        .read(|c| {
            let mut q = c.prepare("SELECT stage, ordinal FROM job WHERE revision_id = ?1 ORDER BY priority DESC")?;
            Ok(q.query_map([&doc("broken.pdf").revision_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?)
        })
        .unwrap();
    assert_eq!(pdf_jobs, [("thumbnail".into(), 1), ("extract".into(), 0)]);

    // The two identical leases share one blob; everything else has its own.
    assert_eq!(count(lib, "SELECT count(*) FROM blob") as usize, docs.len() - 1);
    assert_eq!(blob_files(lib), docs.len() - 1);
    assert_eq!(receipt.duplicates.len(), 1);

    // Keep subfolders: fixtures/src/doc.css lands in folder src under folder fixtures.
    let (folder, parent): (String, String) = lib
        .read(|c| {
            Ok(c.query_row(
                "SELECT f.name, p.name FROM folder f JOIN folder p ON p.id = f.parent_id WHERE f.id = ?1",
                [doc("doc.css").folder_id.as_ref().unwrap()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?)
        })
        .unwrap();
    assert_eq!((folder.as_str(), parent.as_str()), ("src", "fixtures"));
    assert_eq!(count(lib, "SELECT count(*) FROM folder"), 2);
    assert_eq!(fs::read_dir(lib.root().join("staging")).unwrap().count(), 0, "staging left behind");
}

#[test]
fn duplicate_policies_share_one_copy_of_the_bytes() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let (original, copy) = (fixtures().join("lease_scan_final_v2.pdf"), fixtures().join("lease_copy_renamed.pdf"));

    let first = import::import_batch(lib, request(&[&original], false, DuplicatePolicy::Skip, "a")).unwrap();
    let [lease] = first.document_ids.as_slice() else { panic!("{first:?}") };

    let preview = import::preview(lib, ImportPreviewRequest { paths: vec![copy.to_string_lossy().into()] }).unwrap();
    assert!(preview.candidates.is_empty());
    assert_eq!(preview.duplicates[0].existing_document_id, *lease);
    assert_eq!(preview.required_bytes, 0);

    let skip = import::import_batch(lib, request(&[&copy], false, DuplicatePolicy::Skip, "b")).unwrap();
    assert!(skip.document_ids.is_empty());
    assert_eq!(skip.duplicates[0].existing_document_id, *lease);
    assert_eq!(count(lib, "SELECT count(*) FROM import_source"), 1);

    let add = import::import_batch(lib, request(&[&copy], false, DuplicatePolicy::AddSource, "c")).unwrap();
    assert!(add.document_ids.is_empty());
    assert_eq!(add.duplicates[0].existing_document_id, *lease);
    let names: Vec<String> = lib
        .read(|c| {
            let mut q = c.prepare(
                "SELECT s.original_filename FROM import_source s JOIN revision r ON r.id = s.revision_id
                 WHERE r.document_id = ?1 ORDER BY s.rowid",
            )?;
            Ok(q.query_map([lease], |r| r.get(0))?.collect::<Result<_, _>>()?)
        })
        .unwrap();
    assert_eq!(names, ["lease_scan_final_v2.pdf", "lease_copy_renamed.pdf"]);

    let separate = import::import_batch(lib, request(&[&copy], false, DuplicatePolicy::KeepSeparate, "d")).unwrap();
    let [second] = separate.document_ids.as_slice() else { panic!("{separate:?}") };
    assert_ne!(second, lease);
    assert_eq!(separate.duplicates[0].existing_document_id, *lease);

    assert_eq!(count(lib, "SELECT count(*) FROM document"), 2);
    assert_eq!(count(lib, "SELECT count(DISTINCT blob_id) FROM revision"), 1);
    assert_eq!(count(lib, "SELECT count(*) FROM blob"), 1);
    assert_eq!(blob_files(lib), 1);
}

#[test]
fn retried_batch_returns_the_same_receipt_and_imports_nothing_new() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let src = t.dir.with_extension("src");
    fs::create_dir_all(&src).unwrap();
    fs::write(src.join("a.txt"), "alpha").unwrap();
    fs::write(src.join("b.txt"), "beta").unwrap();

    let req = request(&[&src], false, DuplicatePolicy::Skip, "same-key");
    let first = import::import_batch(lib, req.clone()).unwrap();
    assert_eq!(first.document_ids.len(), 2);
    assert_eq!(import::import_batch(lib, req.clone()).unwrap(), first);

    // Interrupted before the receipt was written: the retry resumes and adds nothing.
    lib.write(|c| Ok(c.execute("UPDATE import_batch SET state = 'running', receipt_json = NULL", [])?)).unwrap();
    let resumed = import::import_batch(lib, req).unwrap();
    assert_eq!(resumed, first);
    assert_eq!(count(lib, "SELECT count(*) FROM document"), 2);
    assert_eq!(count(lib, "SELECT count(*) FROM import_source"), 2);
    assert_eq!(count(lib, "SELECT count(*) FROM import_batch"), 1);
    fs::remove_dir_all(&src).unwrap();
}

#[test]
fn inspection_skips_links_hidden_empty_and_the_library_itself() {
    let t = TempLibrary::new();
    let lib = t.lib();
    let src = t.dir.with_extension("src");
    let sub = src.join("sub");
    fs::create_dir_all(&sub).unwrap();
    fs::write(src.join("photo.pdf"), b"\x89PNG\r\n\x1a\n not really a pdf").unwrap();
    fs::write(src.join(".dotfile"), "x").unwrap();
    fs::write(src.join("empty.txt"), "").unwrap();
    fs::write(sub.join("note.txt"), "nested").unwrap();

    let mut expect_skipped = vec![(".dotfile", SkipReason::Hidden), ("empty.txt", SkipReason::Empty)];
    #[cfg(windows)]
    {
        fs::write(src.join("hidden.txt"), "x").unwrap();
        let ok = std::process::Command::new("attrib").arg("+h").arg(src.join("hidden.txt")).status().unwrap();
        assert!(ok.success());
        // A junction back to the parent would be a cycle if followed.
        let ok = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(sub.join("loop"))
            .arg(&src)
            .output()
            .unwrap();
        assert!(ok.status.success(), "{}", String::from_utf8_lossy(&ok.stderr));
        expect_skipped.extend([("hidden.txt", SkipReason::Hidden), ("loop", SkipReason::Link)]);
    }

    let paths = vec![
        src.to_string_lossy().into_owned(),
        sub.join("note.txt").to_string_lossy().into_owned(), // already inside a selected folder
        lib.root().to_string_lossy().into_owned(),          // the library never imports itself
    ];
    let preview = import::preview(lib, ImportPreviewRequest { paths }).unwrap();
    let src_name = src.file_name().unwrap().to_string_lossy().into_owned();
    let mut candidates: Vec<(String, Option<String>, String)> = preview
        .candidates
        .iter()
        .map(|c| (Path::new(&c.path).file_name().unwrap().to_string_lossy().into(), c.relative_folder.clone(), c.format.clone()))
        .collect();
    candidates.sort();
    assert_eq!(
        candidates,
        [
            ("note.txt".into(), Some(format!("{src_name}/sub")), "TXT".into()),
            ("photo.pdf".into(), Some(src_name.clone()), "PNG".into()),
        ]
    );
    let mut skipped: Vec<(String, SkipReason)> = preview
        .skipped
        .iter()
        .map(|s| (Path::new(&s.path).file_name().unwrap().to_string_lossy().into(), s.reason.clone()))
        .collect();
    skipped.sort_by(|a, b| a.0.cmp(&b.0));
    expect_skipped.sort_by(|a, b| a.0.cmp(b.0));
    let expect: Vec<(String, SkipReason)> = expect_skipped.into_iter().map(|(n, r)| (n.into(), r)).collect();
    assert_eq!(skipped, expect);
    assert_eq!(preview.required_bytes, fs::metadata(src.join("photo.pdf")).unwrap().len() + 6);
    assert!(preview.available_bytes.is_some_and(|b| b > 0) || cfg!(not(windows)));

    // The import follows the same rules and never walks into the junction.
    let receipt = import::import_batch(lib, request(&[&src], true, DuplicatePolicy::Skip, "edge")).unwrap();
    assert_eq!(receipt.document_ids.len(), 2);
    let _ = fs::remove_dir_all(&src);
}
