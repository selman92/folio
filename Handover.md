# Folio — Session Handover

**Date:** 2026-12-12  
**Workspace:** `c:\Users\Selman\obsidian\Main\Research\Folio`

## 1. Current State & Workspace Files

All legacy mockups (`Folio.html`, `Blueprint.html`, `Designs.html`, `Carbon*`, `Frost*`, `Grove*`, and old Plum & Apricot PNGs) have been removed. Only the finalized plan and chosen Vellum & Slate design assets remain:

- [Folio Plan.md](Folio%20Plan.md) — Updated product, UI, AI, architecture, and roadmap plan.
- [Design studies/Folio-Refined.html](Design%20studies/Folio-Refined.html) — Standalone interactive mockup containing only **Vellum** (Light, `1`) and **Slate** (Dark, `2`), demonstrating clause-level search highlights, multi-person ownership, saved views, batch selection, collapsible inspector, evidence-backed Inbox review, and Undo.
- Fresh screenshots in `Design studies/`: [Vellum.png](Design%20studies/Vellum.png), [Slate.png](Design%20studies/Slate.png), [Vellum-search.png](Design%20studies/Vellum-search.png), [Vellum-review.png](Design%20studies/Vellum-review.png).

## 2. Decisions Made This Session

1. **Finalized UI Direction — Vellum (Light) + Slate (Dark):**
   - Replaced earlier Plum & Apricot / Carbon / Frost / Grove studies with **Vellum** (warm archival light, 3-pane master-detail split + collapsible inspector) and **Slate** (precision obsidian dark, gallery/list toggle + hover multi-select batch bar + modal reader).
   - Recorded full color tokens, typography (`Instrument Serif`, `DM Sans`, `JetBrains Mono`), upright document previews, category chips (instead of file-extension tabs), and smart review/search behaviors in `Folio Plan.md` (Sections 01 & 02).

2. **Desktop AI Providers — Locally Installed CLI Agents:**
   - Added support in `Folio Plan.md` (Sections 01 & 07) for opt-in **locally installed desktop CLI agents** (`claude`, `codex`, `agy`, `grok`, or custom CLI adapters) alongside rules and local models.
   - Enforced strict safety boundaries: non-interactive print-only invocation with tools/shell/file writes disabled, empty temp working directory, bounded `stdin` text + candidate taxonomy IDs only, strict external JSON validation, explicit cloud disclosure, and per-category/folder local-only exclusions.

3. **Tech Stack & Optional Cloud Sync/Backup:**
   - Confirmed v1 desktop stack from `Folio Plan.md` (Section 04): **React + TypeScript** in **Tauri**, **Rust** library sidecar, **SQLite + FTS5** (local WAL), **PDFium** + **Tesseract** workers, **WIA / ImageCaptureCore** scanning.
   - Added **Cloudflare (R2 + Durable Objects with SQLite + Workers & D1)** in `Folio Plan.md` (Section 10) as the candidate cloud stack for the later optional sync and encrypted backup layer, while keeping local SQLite + local blobs as the primary store on every device.

## 3. Suggested Next Steps

- **Mobile companion mockup (optional):** Design Vellum & Slate mobile views (capture, quick find, offline pinned reader) to match `Folio-Refined.html`.
- **Phase 0 implementation spike (1–2 weeks):** Scaffold the Tauri + React/TypeScript + Rust sidecar repo, prove signed builds on macOS & Windows, implement version handshake + file grants + single-file import + PDFium/Tesseract benchmark on 100 mixed files.
- **Early validation (Days 1–2):** Decide managed copy vs. linked files and whether an encrypted vault is required at launch.

## 4. Suggested Skills for Next Session

- `frontend-design` — If extending the Vellum & Slate mockups (e.g., mobile views or implementing the React UI).
- `find-docs` — For up-to-date Tauri v2 (sidecar, capabilities), SQLite FTS5, PDFium, or Cloudflare R2/Durable Objects APIs when starting Phase 0.
- `to-issues` — If breaking `Folio Plan.md` phases into trackable implementation tickets.
- `vercel-react-best-practices` — When building the React + TypeScript desktop UI.
