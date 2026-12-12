# Folio

A private document library for macOS and Windows, with native mobile capture planned next.

[Open the interactive mockup (Vellum & Slate)](Design%20studies/Folio-Refined.html)

**Start with one promise.** Drop in a badly named PDF, forget where you filed it, and find the right paragraph months later. A scan should be just as easy to retrieve. Opening a document, searching, and filing it by hand should still work on a flight with AI switched off.

![Vellum light workspace](Design%20studies/Vellum.png)

## 01  Product decisions

Build for one person managing their own and their household’s paperwork on one computer first. Use the same application on Mac and Windows. Keep the library local, with an explicit backup and restore path. Installing the app on a second computer will initially create an independent library. If live access to the same library on both machines is essential at launch, bring sync forward before the public beta.

| Decision | Proposed default | What the user gains |
|---|---|---|
| Storage | Copy into a managed library, retain the source | An external rename or disconnected drive cannot break the library |
| Filing | Optional folder and category, multiple tags and people | One lease can belong to two tenants without two files |
| Intelligence | Offline OCR and search; opt-in AI via rules, local models, or locally installed desktop CLI agents | A model or CLI failure never blocks document retrieval; users can reuse existing AI CLIs without extra API setup |
| Naming | Edit a display title, keep the imported filename | Search by either name and choose which one to export |
| Distribution | Signed desktop installers, no account for local use | Open the app and start with a folder drop |
| UI direction | Vellum (Light) + Slate (Dark) themes, independent of layout | Theme follows the system with a manual override. Split, Gallery and List views work in both |
| Later | Explicit device pairing, native capture and offline favorites | Mobile has a clear job before it needs desktop feature parity |

**First release boundary.** Deliver reliable ingestion, PDF reading, indexed search, scans, organization, safe suggestions and recovery. Defer team access, cloud drives, full PDF editing, signatures, chat, email ingestion, and automatic source-file reorganization. Each introduces a separate trust or compatibility problem. Also deferred past v1: direct scanner drivers ("Scan" picks images and groups them into one document), bundled local models, DOCX/XLSX/PPTX adapters, an encrypted vault, semantic search, mobile and sync.

**Decided 2026-12-12.** Managed copies, and no separate vault for v1 (full-disk encryption is the stated assumption). Build and verify on Windows first with cross-platform code; add a macOS CI build later.

**Two choices to validate early.** Estimate how many users expect their existing disk hierarchy to stay authoritative. If managed copies double an unacceptably large archive, prototype a read-only linked mode with missing-file repair. Separately, determine how many people need a passphrase-protected vault against other users of an unlocked computer. That choice affects the index, thumbnails and key recovery from the start.

## 02  Experience and mockups

The library is the home screen. Put search at the top and keep it reachable with Cmd/Ctrl + K. Let document artwork carry most of the information. In the grid, show only the name, format, date and optional star. In the list, use the extra width for people, category and page snippets. Never require someone to empty the Inbox before they can search.

### Try it in under a minute

1. Type **deposit**. Open Apartment lease. The reader lands on page two, with the relevant clause marked. Close it to return to the same search.
2. Clear the query. Choose **Ada Kaya** in the sidebar, then **Filters → Category → Contract**. The same lease appears under both tenants. Edit its tags and undo the change.
3. Open **Inbox → IMG_4821**. Compare the receipt against the proposed title, category and folder. Check Ada only if the name on the page is sufficient evidence. Apply, then undo.
4. Choose **Scan**, capture the sample, and save to Inbox. At phone width, use the central capture button. The prototype never accesses the camera or personal files.

![Vellum 3-pane workspace with shared people and inspector](Design%20studies/Vellum.png)

![Slate dark gallery workspace](Design%20studies/Slate.png)

### Keep routine actions predictable

- **Import.** Drag files anywhere or use Add files. For a folder, count candidates, skipped items, duplicates and required space before committing. Offer “Keep subfolders”. Show progress in one expandable row, with pause, cancel and a failure list. Cancel only work still pending.
- **Find.** Switch to compact results as text appears. Show one result per document with a page number and a short excerpt. Keep folder, person, date and tag constraints visible as removable chips. Offer “Search everywhere” when the scope hides matches.
- **Read.** Open a large page and a narrow inspector. Offer zoom, fit width, page jump, text selection, find within, copy, export and open original. Remember page, zoom and scroll by document revision. Collapse the inspector for narrow windows.
- **Organize.** Shift-select a range, Cmd/Ctrl-select individual files. A temporary toolbar offers move, tag, associate, export and trash. Show how many files change and one undo. Keep folder moves and changes to the imported source clearly separate.
- **Review.** Show evidence beside the document. Accept, change or skip each field. After the last item, return to the previous context. No persistent assistant panel.
- **Recover.** Display “Waiting for password”, “Text still indexing”, “Preview unavailable”, “Choose a clearer scan”, “Out of space” and “Original missing” only where relevant. Every failure exposes a useful next action. Never use an empty results page to indicate indexing failure.

### UI decision & design system

Folio adopts a two-theme, ultra-clean desktop UI defined in [Folio-Refined.html](Design%20studies/Folio-Refined.html): **Vellum** for Light mode and **Slate** for Dark mode (replacing earlier exploratory palettes and layouts).

- **Vellum (Light — default):** Warm archival alabaster rail (`#F7F6F3`), crisp white document list (`#FFFFFF`), softly recessed warm-gray reading well (`#F1EFEA`), hairline borders (`#E7E4DC`), deep charcoal ink (`#181816`), and a restrained terracotta accent (`#B84A27`) reserved for Inbox review badges, active stars, and primary filing confirmation.
- **Slate (Dark):** Precision obsidian canvas (`#0E1012`), elevated graphite sidebar (`#131518`), subtle translucent hairlines (`rgba(255,255,255,0.08)`), warm amber accent (`#E2A354`), and softly damped paper thumbnails inside radial-framed cards so white pages never glare in dark mode.
- **Layout architecture:** Theme and layout are independent. Vellum and Slate are colour themes only; the theme follows the system appearance with a manual override. Three views are available in both: **Split** (the mockup's Vellum 3-pane master-detail: full sidebar with Folders, People, Saved Views, and local-library status → scannable document list with category chips and overlapping multi-person avatars → live upright document reader + collapsible Inspector), **Gallery** (the mockup's Slate grid, opening a document in a full reader overlay that Esc closes) and **List** (dense table). The hover multi-select batch bar works in every view.
- **Typography:** Pair **Instrument Serif** for the Folio wordmark with **DM Sans** for controls and document titles, and **JetBrains Mono** (tabular numerals) for dates, file sizes, reference numbers, page counters, and preserved original filenames (`lease_scan_final_v2.pdf`, `INV-2026-0031.pdf`). Bundle all three families with the app. Never load fonts from the network.
- **Screens not in the mockup:** First run (empty library with a folder drop), import progress, the recovery states listed above and the AI opt-in disclosure are designed within the same tokens during the build.
- **Document presentation:** Keep thumbnails and full-size pages upright, crisp, and unfiltered—no decorative tilt or cropped landscape banners. Use category pills (`Contract`, `Invoice`, `Receipt`, `Statement`, `Travel`) instead of file-extension tabs.
- **Smart surfaces without clutter:** Search transforms list/gallery views into compact excerpt hits with highlighted matches and page numbers; opening a hit jumps directly to the matching page with the clause highlighted. Viewing an Inbox item switches the collapsible Inspector into an evidence-backed **Suggested filing** review panel with per-field checkboxes (and Person unchecked by default) plus an Undo toast.

![Slate dark appearance](Design%20studies/Slate.png)

For production, target 120 ms feedback, 180 ms menus and 220 ms inspector transitions. Animate opacity and transforms. Never delay search for entrance effects. Honor reduced motion, increased contrast and system dark mode. Provide complete keyboard navigation (`Cmd/Ctrl + K` search, `I` inspector toggle, arrow keys), visible focus, screen-reader announcements for result counts and 44 px touch targets. Verify at 200% zoom with VoiceOver and Narrator. Offer a privacy option to hide thumbnails when presenting.

**Mockup scope.** [Folio-Refined.html](Design%20studies/Folio-Refined.html) uses fictional household records, vector document pages, and in-memory state to demonstrate both Vellum and Slate, clause-level search highlights, multi-person ownership, batch selection, Inbox review, and Undo. Production-only capabilities such as disk indexing, device APIs, authentication, and restore are specified below.

## 03  Filing model

Give each organizational tool one question to answer. For a jointly signed apartment lease, the folder is **Home / Apartment**, category **Contract**, tags **Rent** and **Signed**, and people **Selman** and **Ada**. A saved view called “Ada’s active contracts” is a query over the same document. It stores no copies.

| Concept | Rule | Edge case |
|---|---|---|
| Folder | Zero or one parent folder per document, nested folders allowed | Prevent cycles. Removing a folder offers reparenting. Never silently delete its documents |
| Category | Zero or one primary kind, independent of file type | Merge synonymous kinds and preview the number affected |
| Tag | Many labels per document, normalized for uniqueness | Preserve casing for display, offer a reversible merge |
| Person | Many-to-many with optional roles such as owner, tenant, issuer or dependent | Allow identical names. Use aliases and a disambiguating note. Never infer access rights |
| Star | Personal quick access | Preserve it across rename, moves and revisions |
| Inbox | Review status independent of extraction status | Search unreviewed files immediately. Accepting a subset can leave optional fields blank |
| Saved view | Named, versioned filter expression using stable IDs | Recompute on changes. Mark a broken filter instead of broadening results |

A person is a **reference in the catalog**. A future signed-in account is a separate identity. Associating a child, tenant or client with a record never sends an invitation or grants access. A person profile shows linked files by role, recent activity and common categories. Merging profiles previews affected links and preserves an undo record.

### Minimum persistent schema

- **Library, Document.** Stable random IDs, library ID, display title, date on document with precision and provenance, added timestamp, folder ID, category ID, star, review state, current revision, version number and trash timestamp. Store timestamps in UTC and date-only values without a time zone.
- **Blob, Revision, ImportSource.** Separate immutable bytes from metadata. Scope the unique content hash to a library. Track size, media type, original filename, import batch, revision predecessor and capture source. Keep absolute paths optional and private. A rename never rewrites the PDF.
- **Page, TextSpan, Artifact.** Revision ID plus ordinal, dimensions, rotation, text origin, language, confidence, text offsets and optional rectangles. Key previews and extracted text by revision and engine version. Store user corrections separately and retain them during reindexing.
- **Folder, Category, Tag, Person, Alias, DocumentTag, DocumentPerson.** Enforce same-library references. Use unique join keys for each tag and each person/role pair. Index the reverse joins as well as document lookup.
- **Job, Suggestion, Change, SavedView.** Persist stage, attempt, lease expiry, error class, input hash, source version, old and proposed values, evidence and decision. Use monotonically ordered changes for undo and future synchronization. Bound history retention and purge sensitive payloads with the document.

Index active documents by library plus folder, category, document date and added date, with ID as a stable tie-breaker. Keep a separate exact lookup for normalized identifiers. Add indexes after measuring query plans on the target corpus.

## 04  Architecture

**Recommended starting stack.** Build a React and TypeScript interface in a thin Tauri desktop host. Put catalog operations, storage, indexing and job scheduling in a Rust crate (`folio-core`) that is linked into the host for v1 and also ships a small CLI, so every command runs headless without a window. PDF parsing, rendering and OCR run as child worker processes, which is where isolation matters. Use SQLite with FTS5 per library. This gives the frontend a typed contract and keeps heavy processing outside its event loop. The `DocumentClient` contract stays transport-agnostic, so the core can move to a sidecar later without UI changes. The cost is Rust expertise and testing two system webviews.

### Process boundaries

| Component | Owns | Boundary |
|---|---|---|
| Desktop UI | Views, local interaction state, shortcuts, accessibility | Calls a typed DocumentClient. No database access or engine imports |
| Desktop host | Native pickers, drop handles, menus, process lifecycle, OS integrations | Hosts the library core in-process for v1, exposes it through Tauri commands and events, and starts worker child processes |
| Library service | All validation, commands, queries, file ownership, revision checks and transactions | In-process crate behind Tauri commands for v1. No public listening port. A sidecar over inherited pipes stays possible behind the same contract |
| Workers | PDF parsing, rendering, OCR, format adapters, model inference | Limited input per job, output validated by the service. No direct catalog writes |
| Local storage | Original blobs, metadata, page text, full-text indexes, preview cache | Only the service mutates authoritative records. Caches can be discarded |
| Later sync service | Device registration, change transport, encrypted object transfer | Separate authenticated HTTPS API. Native apps remain useful offline |

Keep a single repository with independent packages for contracts, desktop UI, native host, library service, workers, fixtures and benchmarks. Generate TypeScript request types from versioned schemas. Run the frontend against fixtures and the service against contract tests independently. Keep presentation code out of domain decisions. The same command should work in a headless import test without opening a window.

Use the [Tauri architecture](https://v2.tauri.app/concept/architecture/), [sidecar packaging](https://v2.tauri.app/develop/sidecar/) and [capability model](https://v2.tauri.app/security/capabilities/) as implementation references. Prove child startup, crash recovery, binary signing and native file grants in the first iteration. If the team knows C# substantially better, benchmark a self-contained .NET service behind the same interface before committing to Rust. Choose one backend after the spike.

### Contract sketch

| Operation | Request essentials | Result |
|---|---|---|
| ImportBatch | Approved input handles, folder policy, idempotency key | Batch ID, queued records and duplicate decisions |
| Search | Text, structured facets, scope, order, cursor, request ID | Hits with best page, safe text spans, next cursor and indexing completeness |
| GetPage | Revision ID, page, scale bucket | Short-lived read handle, dimensions and text boxes |
| UpdateDocument | Document ID, expected version, field patch, mutation ID | Updated record and undo reference, or conflict with current values |
| ReviewSuggestion | Proposal ID, expected version, accepted keys and edits | Atomic patch, review state and decision history |
| Subscribe | Library ID and last sequence | Resumable change events, job progress and invalidation hints |

For v1 the transport is Tauri commands and events with bounded payload sizes and cancellation IDs. Length-prefixed framing and a version handshake apply only if the core moves to a sidecar. Stream large files by handle or range. Never serialize a whole PDF into a UI message. Coalesce progress events. On restart, reconnect from a sequence number or refresh the current query if history expired. Treat the renderer as untrusted and translate opaque grants into paths only in the trusted host.

**Example search request** for a phrase within Ada’s contracts, with an abbreviated result.

```json
{
  "operation": "Search",
  "requestId": "q42",
  "text": "security deposit",
  "filters": { "personIds": ["p_ada"], "categoryIds": ["c_contract"] },
  "limit": 30
}
```

```json
{
  "requestId": "q42",
  "hits": [{
    "documentId": "d_lease", "revisionId": "r_2",
    "title": "Apartment lease", "page": 2,
    "excerpt": "The security deposit equals one month of rent.",
    "matchOffsets": [[4, 20]]
  }],
  "pendingPages": 0, "nextCursor": null
}
```

Define offsets as zero-based half-open UTF-16 ranges into the returned excerpt and page numbers as one-based. Test emoji, combining marks and right-to-left content across clients. Use opaque cursors tied to the query and index generation. Reset stale cursors explicitly.

## 05  Ingestion, OCR and scanning

### What each format gets

| Input | First meaningful support | Failure behavior |
|---|---|---|
| Searchable PDF | Page preview, native text and positions, page navigation | Ask once for a password if locked. Keep the file usable by metadata if skipped |
| Scanned or mixed PDF | Render and OCR only pages or regions missing usable text | Label partial results, retry individual pages or select another language |
| JPEG, PNG, TIFF | Orient, preview, OCR and group pages into a scan | Preserve originals, warn on glare, blur and extremely large images |
| TXT and Markdown | Plain-text view and indexing, encoding detection | Offer encoding correction. Disable active content |
| DOCX | Extract headings, paragraphs and tables, present a text preview | Open externally for layout fidelity. Use sections where page numbers are unreliable |
| XLSX, PPTX and HEIC | Follow-on adapters for cells, slides and image decoding | Store safely with metadata until an adapter is available |
| Unknown formats | Store accepted files, tag, rename, find by metadata and export | No auto-execution, conversion or promise of searchable content |

### Durable import

1. **Inspect.** Resolve selected handles, reject unexpected links and directory cycles, verify content types and apply size, pixel, page and archive-expansion limits. Check free space. Follow the [OWASP file handling guidance](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html) for untrusted input.
2. **Commit bytes.** Stream to staging on the target volume while hashing. Flush, verify size, then atomically place by hash. Commit the catalog row, import source and queued work in one database transaction. Publish success only after durable storage. Reconcile abandoned staging files and unreferenced blobs after crashes.
3. **Resolve duplicates.** Exact byte match offers “Show existing”, “Add source” or “Keep separate record”. Share bytes for separate records within the library. A similar title, page image or OCR text can suggest a new revision. Never merge automatically.
4. **Make it useful.** Publish the filename and metadata immediately. Prioritize first-page previews and the page the user opens. Extract text in small batches, update page search incrementally and signal remaining work. Schedule suggestions after enough evidence is available.
5. **Recover.** Key jobs by revision, stage, page and engine version. Expire abandoned claims, retry transient errors with bounded backoff and isolate persistent failures. Cancel stale jobs on replacement or trash. A failed OCR pass cannot remove the original or previously verified text.

### OCR quality

Parse and render PDFs with PDFium in an isolated worker. OCR is hybrid (decided 2026-12-12, replacing Tesseract): **PaddleOCR (PP-OCR) models on ONNX Runtime** inside the Rust worker on Windows and as the cross-platform engine, and **Apple Vision** on macOS. Neither needs a separate install or a Python runtime; models and the runtime ship with the app. Test licenses and redistribution of each binary and model before bundling. English and Turkish are the test pair; a Latin-script recognition model must cover both.

Measure text density, character validity and page coverage before OCR. For mixed layouts, retain reliable native spans and OCR uncovered regions. Test rendering near 300 dpi, orientation correction, deskew, contrast and border cleanup against unmodified pages. Store the transform back to source coordinates. Deduplicate overlapping spans and preserve reading order.

Make low-confidence words easy to correct. Keep corrections searchable and reversible. For searchable PDF export, create a derivative with aligned invisible text. Never rewrite the original, including digitally signed files. Explicitly flag handwriting and poor photographs as best effort.

### Capture paths

- **All desktops.** Day one supports scanned PDFs and images from disk. Add an opt-in watch folder with a stable-size check, retry for incomplete writes, exclusion of the managed library and a per-file import ledger. Leave scanner output in place.
- **Direct desktop scanning.** Prototype [Windows Image Acquisition](https://learn.microsoft.com/en-us/windows-hardware/drivers/image/windows-image-acquisition-drivers) and [ImageCaptureCore](https://developer.apple.com/documentation/imagecapturecore/icscannerdevice). Test flatbed, feeder, duplex, cancellation and device removal with real hardware. Offer system scan-to-folder if the device is unsupported.
- **Phone.** Use [VisionKit on iOS](https://developer.apple.com/documentation/visionkit/vndocumentcameraviewcontroller) and evaluate the [Android ML Kit document scanner](https://developers.google.com/ml-kit/vision/doc-scanner). Offer a photo import fallback. Detect edges, correct perspective, review and reorder pages, allow retakes and save a durable offline draft before transfer.

## 06  Search that feels immediate

**One search box, two ways to narrow the answer.** Type remembered words or a reference number. Use visible filters for precise constraints. Allow optional shortcuts such as `person:"Ada Kaya" tag:Signed after:2026-01-01`. Convert recognized clauses into editable chips. Treat unrecognized syntax literally and never forward raw input as an expression.

![Finding a clause by its contents](Design%20studies/Vellum-search.png)

### Retrieval design

1. Maintain a metadata full-text index for title, original filename, person aliases and labels. Maintain a page index for native and OCR text. Keep the indexed source text available so the indexes can be rebuilt. Update affected rows in the same transaction as their searchable fields.
2. Normalize Unicode and whitespace, preserve original spellings and offsets. Store a separate normalized identifier for codes such as INV-2026/0031. Test Turkish dotted and dotless I, accent folding, punctuation, hyphenation, mixed scripts and filenames with digits. Avoid applying an English stemmer to every language.
3. Parse a bounded query tree, quote individual terms, bind SQL parameters and cap prefix expansion. Search exact identifiers first. Start prefix matching after three characters and benchmark two- and three-character prefix indexes against database growth. Use phrase matching for quotes.
4. Apply scope, active revision, trash exclusion and facet predicates before the final result limit. Use OR within a facet and AND between facets. Offer “all selected” for tags or people. Distinguish added date from document date and expose unknown dates.
5. Rank exact IDs and full-title matches above partial title matches. Rank page candidates with BM25, collapse repeated hits to the best page per document, and combine ranked lists by reciprocal rank rather than comparing raw scores across indexes. Use an ID tie-breaker. Never let a 500-page file occupy the entire first page.
6. Return the first 30 results before expensive facet counts. Render escaped text and highlight ranges. When position data exists, jump to the matching area. Otherwise open the nearest page and show the excerpt. Cancel superseded requests and ignore late responses.

[SQLite FTS5](https://www.sqlite.org/fts5.html) provides phrase, prefix, ranking and snippet primitives. Prototype them with realistic OCR errors. Use short write transactions, one writer and independent readers. Test checkpoint behavior under bulk imports. Keep the [WAL database on local storage](https://www.sqlite.org/wal.html), never in a live shared folder.

**Leave semantic search for a measured gap.** Keep a test set of searches people actually miss, such as “paperwork for the broken camera”. Try synonyms, aliases and better extraction first. Add an optional local embedding index only if it improves the top five on this set without degrading exact matches or offline responsiveness.

## 07  AI that earns trust

The first intelligent feature should turn a generic filename into a useful proposal. Keep it asynchronous, optional and reversible. Start with deterministic templates for repeated issuers, invoice numbers and dates. Support a replaceable provider layer on desktop that can run either a **local model** or a **locally installed CLI agent** (such as Claude Code CLI, Codex CLI, AGY, Grok CLI, or a custom CLI adapter) when explicitly enabled by the user.

![Reviewing a proposed filing](Design%20studies/Vellum-review.png)

### From evidence to review

1. Pull selected text from the first page, key regions and relevant headings. Track page and span references. Skip unreadable pages. Pass only the minimum candidate taxonomy and relevant aliases.
2. Require structured output containing proposed fields, supporting spans and an abstain option. Restrict category, tag, folder and person IDs to candidates. Reject invented names, paths, unsupported dates and evidence that cannot be found on the cited page.
3. Build a title from verified fields, for example **2026-12-11 · Northline · Studio equipment**. Fall back to issuer and document kind when the date is uncertain. Handle invalid export characters, reserved filenames, length and collisions only at export time.
4. Show current and suggested values side by side when replacing existing metadata. Preselect only reliable, non-sensitive proposals. Require explicit person confirmation and never auto-create people. If two people share a name, show both or abstain. A billing contact can differ from the owner.
5. Apply accepted fields in one transaction against the expected document version. Stale proposals must be reviewed again. Keep the old values and offer undo. A skipped proposal must not reappear unchanged after every restart.

### Locally installed desktop CLI agents

On desktop, Folio can detect or let the user configure locally installed AI CLIs (`claude`, `codex`, `agy`, `grok`, or a custom command template) as an optional suggestion provider so users can leverage tools they already authenticate with on their machine.

- **One generic adapter.** A single stdin-to-JSON adapter runs a command template, with presets for `claude` and `codex` and a custom template for anything else. It receives only bounded extracted text and candidate taxonomy IDs via `stdin` (never raw file paths or vault handles) and must return strict structured JSON validated by Folio outside the CLI.
- **No tool or filesystem authority.** Coding and agent CLIs must be invoked in non-interactive, print-only mode with tools, shell execution, and file writes disabled (run in an empty temporary working directory with a strict timeout and minimal environment variables). A prompt injection inside a scanned PDF must never be able to execute commands or touch disk.
- **Explicit cloud disclosure & exclusions.** Because installed CLIs typically call external cloud models, enabling one requires per-library opt-in, shows exactly what text is transmitted, and honors per-category or per-folder privacy exclusions (for example, keeping `Health`, `Tax`, or `Finance` documents local-only). Never silently fall back to a CLI provider when offline or disabled.

**Safety boundary.** Treat document text as untrusted data. Whether using a local model or a locally installed CLI agent, the provider has no filesystem, tool, or command access and its output is strictly schema-validated outside the model. An instruction inside a PDF cannot move, edit, or export any file. Follow the [OWASP prompt injection guidance](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html).

**Evaluation.** Start with 300 consented or synthetic labeled documents split by issuer and layout, including negatives, poor scans and ambiguous names. Keep a held-out set. Report precision and coverage by field, category macro-F1, unsupported facts, correction rate, time per review and missed high-risk associations. Calibrate with measured outcomes, never a model’s self-reported confidence. Proposed gate for preselection is at least 98% precision on sufficiently represented fields. Keep rare or weakly tested fields unchecked. Require zero unconfirmed person links in behavioral tests.

After repeated corrections, offer a user-authored rule with a preview of affected documents. Rules can suggest or apply an approved category or tag. Provide a run history and batch undo. Keep physical moves, destructive operations and person assignment outside automatic rules.

## 08  Speed and reliability

The following targets require validation on real hardware. Define a reference laptop on each platform with an SSD and 16 GB RAM, plus an 8 GB stress device. Record CPU, OS, power state, index size and build for every run.

| Interaction | Initial p95 goal | Measurement |
|---|---|---|
| Cold launch | Under 1.5 s | Process start to interactive library with cached metadata |
| Warm search | Under 100 ms | Last keystroke to first painted 30 hits, including debounce |
| Filter change | Under 100 ms | Click to correct first viewport with scope applied |
| Cached preview | Under 150 ms | Open to readable first visible page |
| Uncached preview | Under 700 ms | Typical local digital PDF up to 10 MB, report large outliers separately |
| Bulk import | Under 200 ms for concurrent warm search | While extracting and OCRing a mixed 1,000-file batch |
| Scrolling | 60 fps target on 60 Hz hardware | Record missed frames and long tasks during a sustained scroll |
| Idle | Under 1% CPU averaged over a minute | No active jobs, window visible and untouched |

Use a baseline of 10,000 documents and 100,000 pages. Stress at 100,000 documents and one million pages. Include large image scans, 500-page PDFs, broken files and highly repeated words. Run at least 200 varied warm queries and 30 cold launches per platform. Publish median, p95 and p99 where sample size permits. Log aggregate timings locally without terms, filenames or content.

### Protect the foreground

- Render only visible rows and a small overscan area. Keep stable card dimensions. Cache small cover sizes on disk and bound decoded pages by memory. Drop offscreen high-resolution surfaces first.
- Prioritize visible page, interactive search, first covers, text extraction, OCR, then AI. Start with one OCR worker on battery and two on mains. Adapt to memory pressure and observed latency. Yield between pages and allow a global pause.
- Keep inference unloaded until needed. Test memory, thermal behavior, energy use and package size before bundling a model. Provide a rules-only mode for lower-memory machines.
- Instrument queue wait, parse time, query time, IPC transfer and paint separately. Profile failed budgets before changing storage technology. Add a regression check against fixed hardware and a stable corpus.

**Quality targets.** On 100 known-answer queries, aim for the correct document in the first five for at least 95, exact identifiers in first place when unique, and the correct page for at least 90% of text matches. Measure OCR character error and key-field accuracy separately for clean print, skewed photos and each supported language. Gate release on at least 95% retrieval of known printed identifiers in the clean-scan set. Publish weak categories honestly.

## 09  Privacy, backup and deletion

Design for accidental loss, a lost device, malformed files and unintended disclosure. State the limits of each protection. An unlocked app cannot protect its visible content from someone controlling the same desktop session.

- **Local protection.** Use private application storage and OS credential storage for secrets. Document the full-disk encryption assumption for device loss. Do not advertise a separately encrypted vault until database, temporary files, search indexes, thumbnails and backups are all covered and tested. A high-sensitivity deployment should make that work a prerequisite.
- **Worker isolation.** Restrict parser permissions, disable active content and external resources, cap CPU, memory, time and pixels, and sandbox workers on each OS. Treat a child process alone as insufficient isolation. Track dependency advisories and use signed updates.
- **Privacy.** Disable content telemetry. Redact paths, search terms, names, OCR text and thumbnails from diagnostics. Make diagnostic export reviewable. Avoid recent-document leakage and clear sensitive previews on lock.
- **Trash.** Immediately exclude trashed records from ordinary queries and suggestions. Offer restore for a proposed 30 days, plus explicit permanent deletion. Purge linked derivatives, search rows and history payloads. Delete bytes only when no remaining revision references them. Explain backup retention and the limits of secure erasure.
- **Portable export.** Export originals with safe names, optional folder paths, a versioned JSON manifest, checksums and a human-readable CSV. Include person-role links, tags, categories, dates and user corrections. Never overwrite an existing destination without a conflict decision.

### Restore is a release feature

Take a consistent catalog snapshot using the [SQLite online backup mechanism](https://www.sqlite.org/backup.html). Pin referenced immutable blobs until copying completes. Encrypt the backup with a maintained authenticated archive solution and a recovery secret independent of the computer. Verify the manifest and checksums before announcing success. Skip derived thumbnails and rebuildable search structures where practical.

Provide “Back up now” and an opt-in schedule for an external destination. A suggested starting policy is seven daily and four weekly snapshots. Warn when a destination is unavailable or the last verified backup is stale. Test recovery on a different computer with no original OS credentials. Restore to a separate directory, validate schema and hashes, rebuild indexes, compare counts and open samples before switching libraries. Never replace a healthy library on a failed restore.

## 10  Native mobile and sync

Give the phone three excellent jobs first. Capture a multipage document, find a record while away from the desk, and show a pinned file offline. Use SwiftUI for iOS and Jetpack Compose for Android. Share schemas, fixture tests, terminology and color tokens. Let each client own camera interaction, navigation and accessibility.

**Before sync.** A phone can create a scan and hand off a PDF through the system share sheet for desktop import. This validates capture independently of accounts and hosting. A local-only desktop does not need to run continuously.

**Connected mode.** Introduce an optional authenticated service with device registration, per-library membership, resumable object transfer and an ordered change log. For a private design, plan for client-side encryption, per-device keys, device revocation and an independent recovery process. Use reviewed protocols and a dedicated security review before enabling remote sync. Document what metadata the relay can see. Keep search on the device if the server cannot read documents.

**Candidate cloud stack (sync & optional encrypted backup).** Keep local SQLite + FTS5 and local immutable blobs as the primary store on every device. For the optional connected sync and managed encrypted backup layer, evaluate **Cloudflare**:
- **Cloudflare R2** for encrypted immutable document blobs and encrypted backup snapshots (S3-compatible, zero egress fees for multi-device PDF downloads, direct client transfers via short-lived presigned URLs so large files never stream through Workers).
- **Cloudflare Durable Objects (with SQLite)** — one per library — for the strongly consistent ordered change log, sequence cursors, base-version conflict checks, and WebSocket push updates.
- **Cloudflare Workers + D1** for authentication, device enrollment/revocation, library membership, and presigned URL issuance.

1. Enroll a device by approval on an existing one or via a recovery flow. Download a catalog snapshot and cursor, then fetch subsequent changes. Cache previews selectively. Clearly label which files are available offline.
2. Commit edits locally with an operation ID and base version. Retry idempotently. Upload new immutable versions in resumable chunks, verify integrity and publish the reference after completion. Never replicate a live SQLite file.
3. Merge independent field edits. Detect simultaneous changes to the same scalar and ask the user. Track tag and person additions and removals with operation identities. Preserve conflicting binary revisions. Keep tombstones until acknowledgements or force stale devices through a fresh snapshot.
4. Build a local index for available content. Show partial-coverage status when only metadata is cached. Queue offline scans durably and remove the pending marker only after remote confirmation. Test lost devices, key recovery, interrupted uploads, edits against deleted records and clock skew.

Budget separately for data transfer, storage, operations, incident response and native QA. Sync is a separate release decision. A synchronized deletion can propagate everywhere, so independent backups remain necessary.

## 11  Delivery roadmap

Estimate for one experienced full-time desktop engineer with part-time design and QA support. Ranges are planning assumptions. They include a private desktop beta for both systems, with one tested OCR engine and a limited suggestion provider. Re-estimate after the initial benchmarks. Hardware certification, general availability, a custom encrypted vault, sync and native app releases are outside this estimate.

| Phase | Time | Deliverable and exit test |
|---|---|---|
| 0 · Prove the stack | 1–2 weeks | Open a signed test build on both systems. Import 100 mixed files, find a page and measure worker startup, OCR and memory |
| 1 · Durable library | 2–3 weeks | Managed copies, migrations, hash checks, thumbnail grid, reader, trash and initial restore. Kill the process mid-import and recover cleanly |
| 2 · Retrieval | 2–3 weeks | Page indexing, snippets, ranking, scoped filters, keyboard navigation and list view. Pass the known-answer suite on the baseline corpus |
| 3 · Filing | 1–2 weeks | Folders, categories, tags, people, bulk edits, saved views and undo. Shared lease remains a single record after export and restore |
| 4 · Paper intake | 2–3 weeks | Image import, mixed PDF OCR, watch folder, correction, retry and scanner fallback. Show usable search during backlog |
| 5 · Assisted review | 2–3 weeks | Evidence, suggestions, selective apply, local provider switch and evaluation. Reject unsupported fields and preserve manual edits |
| 6 · Private beta | 2–3 weeks | Cross-platform installers, update and migration tests, backup verification, privacy checks, accessibility, profiling and feedback |

**Total estimate of 12–19 weeks.** The first useful milestone arrives after phases 0–2, approximately 5–8 weeks. If time is tight, ship the retrieval build to a small test group and keep local model inference behind a feature flag. Keep recovery, original preservation and cross-platform testing in scope.

### First ten working days

1. **Days 1–2.** Interview three prospective users. Collect consented or synthetic examples, including bad filenames and bilingual scans. Write 20 known-answer retrieval tasks. Decide managed copy versus linked files and the supported OS and CPU matrix.
2. **Days 3–4.** Package the host and service. Implement version handshake, a file grant, one import command and a progress event. Verify builds on Apple silicon and Windows x64. Decide whether Intel Mac and Windows ARM are launch targets.
3. **Days 5–6.** Store durable bytes, hash and revision metadata. Extract page text and render a preview. Crash between byte placement and catalog commit, then demonstrate reconciliation.
4. **Days 7–8.** Run page search and OCR on mixed samples. Open the correct page for “security deposit”. Measure warm and cold latency while processing scans.
5. **Days 9–10.** Test one scanner path per OS, run a clean-machine restore, and observe three people completing the prototype tasks without instruction. Record the slowest interactions and revise estimates.

### Release checklist

- [ ] A new user imports a folder and finds a named clause without help. At least four of five usability participants complete each core task.
- [ ] Approved files survive crash, disk-full and duplicate scenarios byte-for-byte. No source file changes.
- [ ] Text, tags, folders and people remain searchable after migration, restore and full reindex. Trashed files disappear from hits and counts.
- [ ] A dual-owner file appears once in combined results. A same-name person cannot be linked silently.
- [ ] Search stays within the agreed foreground budget while OCR runs. Failed pages are visible, cancellable and retryable.
- [ ] All essential flows work offline with AI disabled. Malformed files and hostile document instructions cannot trigger external actions.
- [ ] Install, update, rollback, uninstall-with-data-retention and restore are tested on clean machines. Keyboard and accessibility audits pass.
- [ ] The team can explain where files live, what leaves the device, how to export everything and how to recover a lost computer.

**Recommended first build.** Use a scanned two-page lease with an unhelpful filename. Import it, find “security deposit”, open page two, assign two people, restart, restore on a second machine and repeat the search. That single demonstration tests the product’s most important promises together.


## 12  Build plan (parallel waves)

Built by parallel agents under one orchestrator. Each agent works in its own git worktree and owns the directories listed for its track. Shared files (contract, migrations, tokens, primitives, app state) are finished in Wave 0 and changed afterwards only by the orchestrator. A wave starts only after the previous wave's gate passes.

**Repository layout.** `crates/folio-core` (library crate plus the `folio` headless CLI), `apps/desktop/src-tauri` (Tauri host), `apps/desktop/src` (React UI), `fixtures/` (test corpus and known-answer queries).

| Wave | Track | Owns | Exit test |
|---|---|---|---|
| 0 · Foundation | Scaffold | Workspace, contract types with generated TypeScript, schema migration, mock client, tokens, primitives, app frame | Window opens on Windows and shows the mock library in both themes |
| 0 · Foundation | Fixtures | `fixtures/` | Searchable and scanned lease, receipt photo, invoice, Turkish samples, broken and duplicate files, 20 known-answer queries |
| 1 · Build | A · Storage and import | `folio-core/src/store`, `import`, `jobs` | Kill mid-import and reconcile. A duplicate shares one blob |
| 1 · Build | B · Extraction | `folio-core/src/extract` | Page 2 of the scanned lease yields "security deposit" with boxes |
| 1 · Build | C · Search | `folio-core/src/search` | Known-answer queries pass on a seeded database, including Turkish İ/ı |
| 1 · Build | D · Catalog and undo | `folio-core/src/catalog` | The shared lease is one record under two people. Undo restores prior values |
| 1 · Build | E · Shell and library views | `apps/desktop/src/shell`, `library` | Split, Gallery and List match the mockup in both themes against the mock client |
| 1 · Build | F · Reader, inspector, review | `apps/desktop/src/reader`, `inspector` | Search hit opens page 2 highlighted. Inbox review applies and undoes |
| 2 · Connect | Prep (serial) | Contract additions, module stubs, mock client, shared UI fixes, mount points | Checks pass; every Wave 2 track has its seam |
| 2 · Connect | G · Integration | `src-tauri`, `apps/desktop/src/client/tauriClient.ts`, `folio` CLI, job pipeline | The first-build demo in §11 passes end to end |
| 2 · Connect | H · Backup, restore, export | `folio-core/src/backup` | Restore into a clean directory, rebuild indexes, counts match |
| 2 · Connect | I · Suggestions | `folio-core/src/suggest` | Rules and the CLI adapter reject invented values. No unconfirmed person link |
| 2 · Connect | J · Import UI and recovery | `apps/desktop/src/import` | Import progress, failure list and every recovery state are reachable |
| 2 · Connect | K · Settings | `apps/desktop/src/settings` | AI opt-in shows exactly what is sent. Backup and restore are reachable |
| 2 · Connect | L · Catalog management | `apps/desktop/src/manage` | Rename, merge and delete show the affected count first and undo |
| 2 · Connect | M · Intake | `folio-core/src/watch`, `folio-core/src/scan` | Watch folder imports a stable file once. Picked images become one document |

**Decided during Wave 1.** A document whose pages could not be read because no OCR engine is installed shows an "OCR unavailable" state. OCR is whole-page in v1; region-level OCR of mixed pages is deferred. User-authored rules with run history are deferred until the built-in rules and the CLI provider are measured.
| 3 · Harden | Performance, accessibility, adversarial review, Windows installer | Cross-cutting, one finding list per track | Release checklist items testable on one machine |
