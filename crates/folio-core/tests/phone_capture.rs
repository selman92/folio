//! Capture from phone over real HTTPS on 127.0.0.1 (never a LAN address in tests: that would
//! raise a firewall prompt): a two-page document sent page by page becomes one Inbox scan,
//! and sending it again adds nothing.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use folio_core::capture::Session;
use folio_core::db::{Library, new_id};
use ureq::Agent;
use ureq::tls::{Certificate, RootCerts, TlsConfig, TlsProvider};

struct Temp(PathBuf);

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixture(name: &str) -> Vec<u8> {
    fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures").join(name)).unwrap()
}

fn count(lib: &Library, sql: &str) -> i64 {
    lib.read(|c| Ok(c.query_row(sql, [], |r| r.get(0))?)).unwrap()
}

#[test]
fn a_two_page_document_arrives_once_over_https() {
    let t = Temp(std::env::temp_dir().join(new_id("folio-capture-test")));
    let lib = Arc::new(Library::open(t.0.join("lib")).unwrap());
    let dir = t.0.join("capture");
    let session = Session::start(Arc::clone(&lib), &dir, [127, 0, 0, 1].into()).unwrap();
    let url = session.url().to_owned();
    assert!(url.starts_with("https://127.0.0.1:") && url.ends_with('/'), "{url}");

    // A client that trusts only the certificate the session made (through the OS TLS stack).
    let cert = fs::read(dir.join("cert-127.0.0.1.der")).unwrap();
    let tls = TlsConfig::builder()
        .provider(TlsProvider::NativeTls)
        .root_certs(RootCerts::Specific(Arc::new(vec![Certificate::from_der(&cert).to_owned()])))
        .build();
    let agent: Agent = Agent::config_builder()
        .tls_config(tls)
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(120)))
        .build()
        .new_agent();

    let mut page = agent.get(&url).call().unwrap();
    assert_eq!(page.status(), 200);
    assert!(page.body_mut().read_to_string().unwrap().contains("Take photo"));

    let (jpg, png) = (fixture("IMG_4821.jpg"), fixture("kira_sozlesmesi_tarama.png"));
    let send = |doc: &str| {
        let mut answers = Vec::new();
        for (i, (body, kind)) in [(&jpg, "image/jpeg"), (&png, "image/png")].into_iter().enumerate() {
            let mut r = agent
                .post(format!("{url}upload?doc={doc}&page={i}&pages=2"))
                .header("Content-Type", kind)
                .send(body.as_slice())
                .unwrap();
            answers.push((r.status().as_u16(), r.body_mut().read_to_string().unwrap()));
        }
        answers
    };
    let doc = "7f1d2c3b-aaaa-4bbb-8ccc-0123456789ab";
    let answers = send(doc);
    assert_eq!(answers[0], (200, "page 1 of 2 received".into()));
    assert_eq!(answers[1], (200, "added to the Folio Inbox".into()));

    let one = "SELECT count(*) FROM document d JOIN revision r ON r.id = d.current_revision_id
               WHERE d.review_state = 'inbox' AND r.capture_source = 'scan'";
    assert_eq!(count(&lib, "SELECT count(*) FROM document"), 1);
    assert_eq!(count(&lib, one), 1);
    assert_eq!(count(&lib, "SELECT count(*) FROM import_source"), 2, "one source per page");
    assert!(count(&lib, "SELECT count(*) FROM document WHERE title LIKE 'Phone scan %'") == 1);
    assert_eq!(session.received(), 1);

    // The answer got lost and the phone sends the same document again: nothing new.
    let again = send(doc);
    assert_eq!(again[1].0, 200);
    assert_eq!(count(&lib, "SELECT count(*) FROM document"), 1);
    assert_eq!(session.received(), 1);

    // Staged pages are gone once imported, and the folder once the session stops.
    let staging = dir.join("staging");
    assert!(fs::read_dir(&staging).unwrap().flatten().all(|d| fs::read_dir(d.path()).unwrap().next().is_none()));
    drop(session);
    assert!(!staging.exists());
    assert!(agent.get(&url).call().is_err(), "still listening after stop");
}
