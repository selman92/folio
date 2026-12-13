use rusqlite::{Connection, OptionalExtension};

use super::enum_from_sql;
use crate::contract::{DocDate, DocumentFlag, DocumentRecord, PersonLink};
use crate::error::FolioError;

/// Loads full records for `ids`, in the given order. Trashed documents are included; the
/// caller decides scope. Fails with `NotFound` on an unknown ID.
// ponytail: four small queries per document; fine for a 30-row page, batch with
// `WHERE id IN (...)` if list rendering shows up in profiles.
pub fn load_documents(conn: &Connection, ids: &[String]) -> Result<Vec<DocumentRecord>, FolioError> {
    let mut doc = conn.prepare_cached(
        "SELECT d.id, d.current_revision_id, d.title, r.original_filename, b.media_type, b.size,
                coalesce(r.page_count, 0), d.doc_date, d.doc_date_precision, d.doc_date_source,
                d.added_at, d.folder_id, d.category_id, d.starred, d.review_state, d.version,
                d.trashed_at, b.missing_at IS NOT NULL, r.predecessor_id IS NOT NULL,
                (SELECT count(*) FROM document_note n WHERE n.document_id = d.id)
         FROM document d
         JOIN revision r ON r.id = d.current_revision_id
         JOIN blob b ON b.id = r.blob_id
         WHERE d.id = ?1",
    )?;
    let mut tags = conn.prepare_cached(
        "SELECT dt.tag_id FROM document_tag dt JOIN tag t ON t.id = dt.tag_id
         WHERE dt.document_id = ?1 ORDER BY t.name_key, t.id",
    )?;
    let mut people = conn.prepare_cached(
        "SELECT person_id, role FROM document_person WHERE document_id = ?1 ORDER BY created_at, rowid",
    )?;
    let mut jobs = conn.prepare_cached(
        "SELECT DISTINCT state, stage, coalesce(error_class, '') FROM job
         WHERE revision_id = ?1 AND state IN ('queued', 'running', 'failed')",
    )?;

    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        let row = doc
            .query_row([id], |r| {
                Ok((
                    DocumentRecord {
                        id: r.get(0)?,
                        revision_id: r.get(1)?,
                        title: r.get(2)?,
                        format: String::new(),
                        original_filename: r.get(3)?,
                        media_type: r.get(4)?,
                        size_bytes: r.get::<_, i64>(5)? as u64, // CHECK (size >= 0)
                        page_count: r.get(6)?,
                        date: None,
                        added_at: r.get(10)?,
                        folder_id: r.get(11)?,
                        category_id: r.get(12)?,
                        tag_ids: Vec::new(),
                        people: Vec::new(),
                        starred: r.get(13)?,
                        review_state: crate::contract::ReviewState::Inbox,
                        version: r.get(15)?,
                        flags: Vec::new(),
                        thumbnail_url: None, // ponytail: filled by the host once it serves page images (Wave 2)
                        trashed_at: r.get(16)?,
                        has_source_scan: r.get(18)?,
                        note_count: r.get(19)?,
                    },
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, Option<String>>(9)?,
                    r.get::<_, String>(14)?,
                    r.get::<_, bool>(17)?,
                ))
            })
            .optional()?;
        let Some((mut rec, date, precision, source, review_state, missing)) = row else {
            return Err(FolioError::NotFound(format!("document {id}")));
        };

        rec.format = format_label(&rec.original_filename, &rec.media_type);
        rec.review_state = enum_from_sql(&review_state)?;
        if let (Some(value), Some(p), Some(s)) = (date, precision, source) {
            rec.date = Some(DocDate { value, precision: enum_from_sql(&p)?, source: enum_from_sql(&s)? });
        }
        rec.tag_ids = tags.query_map([id], |r| r.get(0))?.collect::<Result<_, _>>()?;
        rec.people = people
            .query_map([id], |r| {
                let role: String = r.get(1)?;
                Ok(PersonLink { person_id: r.get(0)?, role: (!role.is_empty()).then_some(role) })
            })?
            .collect::<Result<_, _>>()?;

        let job_rows: Vec<(String, String, String)> = jobs
            .query_map([&rec.revision_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?;
        for (state, stage, class) in job_rows {
            let flag = match (state.as_str(), stage.as_str(), class.as_str()) {
                ("queued" | "running", _, _) => Some(DocumentFlag::Indexing),
                ("failed", _, "needsPassword") => Some(DocumentFlag::NeedsPassword),
                ("failed", _, "previewUnavailable") => Some(DocumentFlag::PreviewUnavailable),
                ("failed", _, "poorScan") => Some(DocumentFlag::PoorScan),
                ("failed", "ocr", "unsupported") => Some(DocumentFlag::OcrUnavailable),
                _ => None,
            };
            if let Some(flag) = flag.filter(|f| !rec.flags.contains(f)) {
                rec.flags.push(flag);
            }
        }
        if missing {
            rec.flags.push(DocumentFlag::OriginalMissing);
        }
        out.push(rec);
    }
    Ok(out)
}

/// `PDF`, `JPG`, ... from the original filename, else from the media type.
fn format_label(filename: &str, media_type: &str) -> String {
    match filename.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() && ext.len() <= 5 => ext.to_uppercase(),
        _ => media_type.rsplit('/').next().unwrap_or("file").to_uppercase(),
    }
}
