use std::collections::HashMap;

use crate::contract::{HomeAttentionCounts, HomeCategorySlice, HomeMonthPoint, HomeSummary};
use crate::db::{Library, load_documents, now_ms};
use crate::error::FolioError;
use crate::extract;

/// Read-only dashboard summary for the active (non-trashed) library documents.
pub fn home_summary(lib: &Library) -> Result<HomeSummary, FolioError> {
    home_summary_at(lib, now_ms())
}

fn home_summary_at(lib: &Library, now: i64) -> Result<HomeSummary, FolioError> {
    let l = lib.id();
    let (months, start_ms, end_ms) = month_window(now)?;
    let first_ym = &months[0];
    let last_ym = &months[11];

    lib.read(|c| {
        // 1. Base counts over active documents on their current revision.
        let (document_count, total_bytes, inbox_count, unfiled_count, starred_count, indexed_count): (
            u32,
            u64,
            u32,
            u32,
            u32,
            u32,
        ) = c.query_row(
            "SELECT count(*),
                    coalesce(sum(b.size), 0),
                    coalesce(sum(CASE WHEN d.review_state = 'inbox' THEN 1 ELSE 0 END), 0),
                    coalesce(sum(CASE WHEN d.folder_id IS NULL THEN 1 ELSE 0 END), 0),
                    coalesce(sum(CASE WHEN d.starred = 1 THEN 1 ELSE 0 END), 0),
                    coalesce(sum(CASE WHEN NOT EXISTS (
                        SELECT 1 FROM job j
                        WHERE j.revision_id = d.current_revision_id
                          AND (
                              j.state IN ('queued', 'running')
                              OR (j.state = 'failed' AND j.stage IN ('extract', 'ocr', 'index'))
                          )
                    ) THEN 1 ELSE 0 END), 0)
             FROM document d
             JOIN revision r ON r.id = d.current_revision_id
             JOIN blob b ON b.id = r.blob_id
             WHERE d.library_id = ?1 AND d.trashed_at IS NULL",
            [l],
            |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )?;

        let pending_jobs: u32 = c.query_row(
            "SELECT count(*)
             FROM document d
             JOIN job j ON j.revision_id = d.current_revision_id
             WHERE d.library_id = ?1 AND d.trashed_at IS NULL
               AND j.state IN ('queued', 'running')",
            [l],
            |r| r.get(0),
        )?;

        // 2. Attention counts over active documents on their current revision.
        let (needs_password, poor_scan, ocr_unavailable, failed_jobs, total_flagged_docs): (
            u32,
            u32,
            u32,
            u32,
            u32,
        ) = c.query_row(
            "SELECT count(DISTINCT CASE WHEN j.state = 'failed' AND j.error_class = 'needsPassword' THEN d.id END),
                    count(DISTINCT CASE WHEN j.state = 'failed' AND j.error_class = 'poorScan' THEN d.id END),
                    count(DISTINCT CASE WHEN j.state = 'failed' AND j.stage = 'ocr' AND j.error_class = 'unsupported' THEN d.id END),
                    count(DISTINCT CASE WHEN j.state = 'failed' AND j.engine_version <> ?2 THEN d.id END),
                    count(DISTINCT CASE WHEN (
                        b.missing_at IS NOT NULL
                        OR (j.state = 'failed' AND (
                            j.error_class IN ('needsPassword', 'poorScan', 'previewUnavailable')
                            OR (j.stage = 'ocr' AND j.error_class = 'unsupported')
                            OR j.engine_version <> ?2
                        ))
                    ) THEN d.id END)
             FROM document d
             JOIN revision r ON r.id = d.current_revision_id
             JOIN blob b ON b.id = r.blob_id
             LEFT JOIN job j ON j.revision_id = d.current_revision_id
             WHERE d.library_id = ?1 AND d.trashed_at IS NULL",
            (l, extract::FLAG_ENGINE),
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )?;

        let attention = HomeAttentionCounts {
            needs_password,
            poor_scan,
            ocr_unavailable,
            failed_jobs,
            total_flagged_docs,
        };

        // 3. Needs review count & up to 6 prioritized items (flagged first, then inbox, newest added_at first).
        let needs_review_count: u32 = c.query_row(
            "SELECT count(DISTINCT d.id)
             FROM document d
             JOIN revision r ON r.id = d.current_revision_id
             JOIN blob b ON b.id = r.blob_id
             LEFT JOIN job j ON j.revision_id = d.current_revision_id
             WHERE d.library_id = ?1 AND d.trashed_at IS NULL
               AND (
                   d.review_state = 'inbox'
                   OR b.missing_at IS NOT NULL
                   OR (j.state = 'failed' AND (
                       j.error_class IN ('needsPassword', 'poorScan', 'previewUnavailable')
                       OR (j.stage = 'ocr' AND j.error_class = 'unsupported')
                       OR j.engine_version <> ?2
                   ))
               )",
            (l, extract::FLAG_ENGINE),
            |r| r.get(0),
        )?;

        let review_ids: Vec<String> = {
            let mut q = c.prepare(
                "SELECT d.id,
                        (b.missing_at IS NOT NULL OR EXISTS (
                            SELECT 1 FROM job j
                            WHERE j.revision_id = d.current_revision_id
                              AND j.state = 'failed'
                              AND (
                                  j.error_class IN ('needsPassword', 'poorScan', 'previewUnavailable')
                                  OR (j.stage = 'ocr' AND j.error_class = 'unsupported')
                                  OR j.engine_version <> ?2
                              )
                        )) AS is_flagged
                 FROM document d
                 JOIN revision r ON r.id = d.current_revision_id
                 JOIN blob b ON b.id = r.blob_id
                 WHERE d.library_id = ?1 AND d.trashed_at IS NULL
                   AND (
                       d.review_state = 'inbox'
                       OR b.missing_at IS NOT NULL
                       OR EXISTS (
                           SELECT 1 FROM job j
                           WHERE j.revision_id = d.current_revision_id
                             AND j.state = 'failed'
                             AND (
                                 j.error_class IN ('needsPassword', 'poorScan', 'previewUnavailable')
                                 OR (j.stage = 'ocr' AND j.error_class = 'unsupported')
                                 OR j.engine_version <> ?2
                             )
                       )
                   )
                 ORDER BY is_flagged DESC, d.added_at DESC, d.id ASC
                 LIMIT 6",
            )?;
            let rows = q.query_map((l, extract::FLAG_ENGINE), |r| r.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let needs_review_items = load_documents(c, &review_ids)?;

        // 4. Category composition (including Uncategorized).
        let categories: Vec<HomeCategorySlice> = {
            let mut q = c.prepare(
                "SELECT d.category_id, coalesce(cat.name, 'Uncategorized'), cat.color,
                        count(*) AS cnt, coalesce(sum(b.size), 0) AS total_bytes
                 FROM document d
                 JOIN revision r ON r.id = d.current_revision_id
                 JOIN blob b ON b.id = r.blob_id
                 LEFT JOIN category cat ON cat.id = d.category_id
                 WHERE d.library_id = ?1 AND d.trashed_at IS NULL
                 GROUP BY d.category_id, cat.name, cat.color
                 ORDER BY cnt DESC, coalesce(cat.name, 'Uncategorized') COLLATE NOCASE ASC",
            )?;
            let rows = q.query_map([l], |r| {
                Ok(HomeCategorySlice {
                    category_id: r.get(0)?,
                    name: r.get(1)?,
                    color: r.get(2)?,
                    count: r.get(3)?,
                    bytes: r.get::<_, i64>(4)? as u64,
                })
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };

        // 5. 12-month filing activity (added_at & doc_date).
        let mut added_by_month: HashMap<String, u32> = HashMap::new();
        {
            let mut q = c.prepare(
                "SELECT strftime('%Y-%m', d.added_at / 1000, 'unixepoch') AS m, count(*)
                 FROM document d
                 WHERE d.library_id = ?1 AND d.trashed_at IS NULL
                   AND d.added_at >= ?2 AND d.added_at < ?3
                 GROUP BY m",
            )?;
            let rows = q.query_map((l, start_ms, end_ms), |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?)))?;
            for row in rows {
                let (m, cnt) = row?;
                added_by_month.insert(m, cnt);
            }
        }

        let mut doc_date_by_month: HashMap<String, u32> = HashMap::new();
        {
            let mut q = c.prepare(
                "SELECT substr(d.doc_date, 1, 7) AS m, count(*)
                 FROM document d
                 WHERE d.library_id = ?1 AND d.trashed_at IS NULL
                   AND d.doc_date IS NOT NULL
                   AND substr(d.doc_date, 1, 7) BETWEEN ?2 AND ?3
                 GROUP BY m",
            )?;
            let rows = q.query_map((l, first_ym, last_ym), |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?)))?;
            for row in rows {
                let (m, cnt) = row?;
                doc_date_by_month.insert(m, cnt);
            }
        }

        let activity: Vec<HomeMonthPoint> = months
            .iter()
            .map(|m| HomeMonthPoint {
                month: m.clone(),
                added_count: added_by_month.get(m).copied().unwrap_or(0),
                doc_date_count: doc_date_by_month.get(m).copied().unwrap_or(0),
            })
            .collect();

        let added_this_month = activity[11].added_count;
        let added_last_month = activity[10].added_count;

        Ok(HomeSummary {
            document_count,
            total_bytes,
            inbox_count,
            unfiled_count,
            starred_count,
            indexed_count,
            pending_jobs,
            added_this_month,
            added_last_month,
            needs_review_count,
            attention,
            categories,
            activity,
            needs_review_items,
        })
    })
}

fn month_window(now_ms: i64) -> Result<(Vec<String>, i64, i64), FolioError> {
    let secs = now_ms.div_euclid(1000);
    let dt = time::OffsetDateTime::from_unix_timestamp(secs)
        .map_err(|e| FolioError::Internal(format!("invalid timestamp {now_ms}: {e}")))?;
    let cur_year = dt.year();
    let cur_month = dt.month() as u8;

    let mut months = Vec::with_capacity(12);
    for delta in -11..=0 {
        let (y, m) = shift_month(cur_year, cur_month, delta);
        months.push(format!("{y:04}-{m:02}"));
    }

    let (start_y, start_m) = shift_month(cur_year, cur_month, -11);
    let (end_y, end_m) = shift_month(cur_year, cur_month, 1);
    let start_ms = month_start_ms(start_y, start_m)?;
    let end_ms = month_start_ms(end_y, end_m)?;
    Ok((months, start_ms, end_ms))
}

fn shift_month(year: i32, month: u8, delta: i32) -> (i32, u8) {
    let total = year * 12 + (month as i32 - 1) + delta;
    let y = total.div_euclid(12);
    let m = (total.rem_euclid(12) + 1) as u8;
    (y, m)
}

fn month_start_ms(year: i32, month: u8) -> Result<i64, FolioError> {
    let m = time::Month::try_from(month)
        .map_err(|e| FolioError::Internal(format!("invalid month {month}: {e}")))?;
    let date = time::Date::from_calendar_date(year, m, 1)
        .map_err(|e| FolioError::Internal(format!("invalid date {year}-{month}-01: {e}")))?;
    let dt = date.midnight().assume_utc();
    Ok((dt.unix_timestamp_nanos() / 1_000_000) as i64)
}
