//! Track M exit tests: the watch folder imports stable files exactly once and never touches them.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use folio_core::contract::SetWatchFolderRequest;
use folio_core::db::{Library, new_id};
use folio_core::{store, watch};

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures").join(name)
}

/// A scratch directory removed on drop.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(new_id("folio-watch-test"));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn set(lib: &Library, path: &Path) -> Result<Option<folio_core::contract::WatchFolderStatus>, folio_core::error::FolioError> {
    watch::set_watch_folder(lib, SetWatchFolderRequest { path: Some(path.to_string_lossy().into_owned()) })
}

fn count(lib: &Library, sql: &str) -> i64 {
    lib.read(|c| Ok(c.query_row(sql, [], |r| r.get(0))?)).unwrap()
}

fn snapshot(dir: &Path) -> BTreeMap<PathBuf, (Vec<u8>, SystemTime)> {
    fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .map(|p| (p.clone(), (fs::read(&p).unwrap(), fs::metadata(&p).unwrap().modified().unwrap())))
        .collect()
}

#[test]
fn stable_files_are_imported_exactly_once() {
    let s = Scratch::new();
    let (lib_dir, inbox) = (s.0.join("library"), s.0.join("scans"));
    fs::create_dir_all(&inbox).unwrap();
    let lib = Library::open(&lib_dir).unwrap();
    let status = set(&lib, &inbox).unwrap().unwrap();
    assert!(status.available && status.imported == 0 && status.last_imported_at.is_none());

    // A scanner writing a file in pieces, still growing at every tick.
    let full = fs::read(fixture("lease_scan_final_v2.pdf")).unwrap();
    let scan = inbox.join("scan_0001.pdf");
    let mut writer = fs::File::create(&scan).unwrap();
    for chunk in full.chunks(full.len() / 3 + 1) {
        writer.write_all(chunk).unwrap();
        writer.flush().unwrap();
        assert_eq!(watch::tick(&lib).unwrap(), 0, "imported while growing");
    }
    // Complete but the writer still holds it: Windows sees the open handle.
    #[cfg(windows)]
    assert_eq!(watch::tick(&lib).unwrap(), 0, "imported while still open for writing");
    drop(writer);
    // Partial-download names and hidden files are never picked up.
    fs::write(inbox.join("next.pdf.crdownload"), &full).unwrap();
    fs::write(inbox.join(".DS_Store"), b"x").unwrap();
    let before = snapshot(&inbox);

    let imported: Vec<u32> = (0..3).map(|_| watch::tick(&lib).unwrap()).collect();
    assert_eq!(imported.iter().sum::<u32>(), 1, "{imported:?}");
    assert_eq!(watch::tick(&lib).unwrap(), 0, "second pass imported again");
    assert_eq!(count(&lib, "SELECT count(*) FROM document"), 1);
    // The whole file, not a prefix of it.
    let (sha, size): (String, i64) =
        lib.read(|c| Ok(c.query_row("SELECT sha256, size FROM blob", [], |r| Ok((r.get(0)?, r.get(1)?)))?)).unwrap();
    assert_eq!((sha, size as u64), store::hash_file(&scan).unwrap());
    let (source, review): (String, String) = lib
        .read(|c| Ok(c.query_row("SELECT r.capture_source, d.review_state FROM revision r JOIN document d ON d.id = r.document_id", [], |r| Ok((r.get(0)?, r.get(1)?)))?))
        .unwrap();
    assert_eq!((source.as_str(), review.as_str()), ("watch", "inbox"));
    assert_eq!(snapshot(&inbox), before, "a watched file changed");
    let status = watch::get_watch_folder(&lib).unwrap().unwrap();
    assert!(status.imported == 1 && status.last_imported_at.is_some(), "{status:?}");

    // Restart: the ledger survives, nothing comes in twice.
    drop(lib);
    let lib = Library::open(&lib_dir).unwrap();
    assert_eq!(watch::tick(&lib).unwrap() + watch::tick(&lib).unwrap(), 0, "re-imported after reopening");

    // The scanner overwrites the file with a different document: a new import.
    fs::write(&scan, fs::read(fixture("INV-2026-0031.pdf")).unwrap()).unwrap();
    let before = snapshot(&inbox);
    let imported: Vec<u32> = (0..3).map(|_| watch::tick(&lib).unwrap()).collect();
    assert_eq!(imported.iter().sum::<u32>(), 1, "{imported:?}");
    assert_eq!(count(&lib, "SELECT count(*) FROM document"), 2);
    assert_eq!(snapshot(&inbox), before, "a watched file changed");
    assert_eq!(watch::get_watch_folder(&lib).unwrap().unwrap().imported, 2);
}

#[test]
fn replaced_content_with_the_same_size_and_time_is_imported_again() {
    let s = Scratch::new();
    let scans = s.0.join("scans");
    fs::create_dir_all(&scans).unwrap();
    let lib = Library::open(s.0.join("library")).unwrap();
    set(&lib, &scans).unwrap();
    let file = scans.join("note.txt");
    fs::write(&file, b"first version of the note").unwrap();
    let ticks = |lib: &Library| (0..3).map(|_| watch::tick(lib).unwrap()).sum::<u32>();
    assert_eq!(ticks(&lib), 1);

    // Same length, then the modification time put back (as a timestamp-preserving copy does).
    let mtime = fs::metadata(&file).unwrap().modified().unwrap();
    fs::write(&file, b"other version of the note").unwrap();
    fs::File::options().write(true).open(&file).unwrap().set_modified(mtime).unwrap();
    assert_eq!(fs::metadata(&file).unwrap().modified().unwrap(), mtime);
    assert_eq!(ticks(&lib), 1, "the new content was not imported");
    assert_eq!(count(&lib, "SELECT count(*) FROM document"), 2);
    assert_eq!(ticks(&lib), 0, "imported twice");
}

#[test]
fn library_and_links_are_refused() {
    let s = Scratch::new();
    let lib_dir = s.0.join("library");
    let lib = Library::open(&lib_dir).unwrap();
    let file = s.0.join("a.txt");
    fs::write(&file, b"x").unwrap();
    fs::create_dir_all(lib_dir.join("blobs")).unwrap();

    // The library's parent (library inside the watched tree), the library, a folder inside
    // it, a missing path and a file.
    for bad in [s.0.clone(), lib_dir.clone(), lib_dir.join("blobs"), s.0.join("missing"), file] {
        let err = set(&lib, &bad).unwrap_err();
        assert_eq!(err.class(), "invalid", "{} -> {err}", bad.display());
    }
    #[cfg(windows)]
    {
        let (target, junction) = (s.0.join("target"), s.0.join("junction"));
        fs::create_dir_all(&target).unwrap();
        let ok = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&junction).arg(&target).output().unwrap();
        assert!(ok.status.success());
        assert_eq!(set(&lib, &junction).unwrap_err().class(), "invalid");
    }
    assert!(watch::get_watch_folder(&lib).unwrap().is_none());

    // Turning it off clears the setting.
    let scans = s.0.join("scans");
    fs::create_dir_all(&scans).unwrap();
    assert!(set(&lib, &scans).unwrap().is_some());
    assert!(watch::set_watch_folder(&lib, SetWatchFolderRequest { path: None }).unwrap().is_none());
    assert!(watch::get_watch_folder(&lib).unwrap().is_none());
    assert_eq!(watch::tick(&lib).unwrap(), 0);
}

#[test]
fn unplugged_folder_is_a_state_not_an_error() {
    let s = Scratch::new();
    let lib = Library::open(s.0.join("library")).unwrap();
    let (scans, away) = (s.0.join("scans"), s.0.join("scans-away"));
    fs::create_dir_all(&scans).unwrap();
    fs::copy(fixture("notes.txt"), scans.join("notes.txt")).unwrap();
    set(&lib, &scans).unwrap();
    assert_eq!(watch::tick(&lib).unwrap(), 0); // first sighting

    fs::rename(&scans, &away).unwrap();
    for _ in 0..3 {
        assert_eq!(watch::tick(&lib).unwrap(), 0);
    }
    let status = watch::get_watch_folder(&lib).unwrap().unwrap();
    assert!(!status.available && status.path == scans.to_string_lossy(), "{status:?}");

    fs::rename(&away, &scans).unwrap();
    assert!(watch::get_watch_folder(&lib).unwrap().unwrap().available);
    let imported: u32 = (0..2).map(|_| watch::tick(&lib).unwrap()).sum();
    assert_eq!(imported, 1);
    assert_eq!(count(&lib, "SELECT count(*) FROM document"), 1);
}
