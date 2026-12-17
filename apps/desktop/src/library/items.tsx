import type { ChangeEvent, MouseEvent } from 'react';
import { useSettings, type DocumentFlag, type DocumentRecord, type SearchHit, type useCatalog } from '../client';
import { AvatarStack, CategoryPill, Checkbox, Highlight, Icon, formatDocDate } from '../ui';

export type Catalog = ReturnType<typeof useCatalog>;

export interface ItemProps {
  doc: DocumentRecord;
  /** Present in search mode: page, excerpt and match offsets. */
  hit?: SearchHit;
  catalog: Catalog;
  tabIndex: 0 | -1;
  /** Open in the reader. */
  current: boolean;
  /** In the batch selection. */
  selected: boolean;
  onOpen: (e: MouseEvent) => void;
  /** Checkbox: toggle, or select a range with Shift. */
  onSelect: (range: boolean) => void;
  onStar: () => void;
}

const FLAG_LABEL: Record<DocumentFlag, string> = {
  indexing: 'Text still indexing',
  needsPassword: 'Waiting for password',
  previewUnavailable: 'Preview unavailable',
  poorScan: 'Choose a clearer scan',
  originalMissing: 'Original missing',
  ocrUnavailable: 'OCR unavailable',
};

function Flags({ flags }: { flags: DocumentFlag[] }) {
  return flags.map((f) => (
    <span key={f} className={`lib-flag lib-flag-${f}`}>
      {FLAG_LABEL[f]}
    </span>
  ));
}

/** Upright, uncropped first page; a format label until a cover exists or while covers are hidden. */
function Thumb({ doc, className }: { doc: DocumentRecord; className: string }) {
  const hidden = useSettings().data?.hideThumbnails;
  const url = hidden || doc.flags.includes('previewUnavailable') ? null : doc.thumbnailUrl;
  return (
    <span className={`lib-thumb ${className}`}>
      {url ? <img src={url} alt="" decoding="async" draggable={false} /> : <span className="lib-thumb-none mono">{doc.format}</span>}
    </span>
  );
}

function SelectBox({ doc, selected, onSelect, tabIndex, className }: Pick<ItemProps, 'doc' | 'selected' | 'onSelect' | 'tabIndex'> & { className: string }) {
  return (
    <span className={`lib-select ${className}`}>
      <Checkbox
        checked={selected}
        tabIndex={tabIndex}
        aria-label={`Select ${doc.title}`}
        onChange={(e: ChangeEvent<HTMLInputElement>) => onSelect((e.nativeEvent as MouseEvent['nativeEvent']).shiftKey)}
      />
    </span>
  );
}

function StarButton({ doc, onStar, tabIndex, className }: Pick<ItemProps, 'doc' | 'onStar' | 'tabIndex'> & { className: string }) {
  return (
    <button
      type="button"
      className={`lib-star ${className}${doc.starred ? ' is-on' : ''}`}
      tabIndex={tabIndex}
      aria-pressed={doc.starred}
      aria-label={`Star ${doc.title}`}
      title={doc.starred ? 'Remove star' : 'Star'}
      onClick={onStar}
    >
      <Icon name="star" size={13} filled={doc.starred} />
    </button>
  );
}

const people = (doc: DocumentRecord, catalog: Catalog) =>
  doc.people.map((p) => ({ id: p.personId, name: catalog.people.get(p.personId)?.name ?? 'Unknown', role: p.role }));

const folderLabel = (doc: DocumentRecord, catalog: Catalog) =>
  (doc.folderId && catalog.folders.get(doc.folderId)?.name) || 'Unfiled';

function Category({ doc, catalog }: { doc: DocumentRecord; catalog: Catalog }) {
  const c = doc.categoryId ? catalog.categories.get(doc.categoryId) : undefined;
  return c ? <CategoryPill name={c.name} color={c.color} /> : null;
}

const Review = () => <span className="lib-review">Needs review</span>;
/** Where the excerpt comes from: a page number, or a note on the document. */
const Page = ({ hit }: { hit?: SearchHit }) =>
  hit?.page ? <span className="lib-page mono">p. {hit.page}</span>
  : hit?.matchedNote ? <span className="lib-page lib-page-note"><Icon name="note" size={11} />Note</span>
  : null;

const openProps = (p: ItemProps) => ({
  type: 'button' as const,
  'data-focus': true,
  'data-doc-id': p.doc.id,
  tabIndex: p.tabIndex,
  'aria-current': p.current || undefined,
  onClick: p.onOpen,
});

const state = (p: ItemProps) => `${p.selected ? ' is-selected' : ''}${p.current ? ' is-current' : ''}`;

/** Split view: the mockup's Vellum list row; with a hit, a snippet and page number. */
export function SplitRow(p: ItemProps) {
  const { doc, hit, catalog } = p;
  return (
    <div className={`lib-item lib-row${hit ? ' is-hit' : ''}${state(p)}`}>
      <button className="lib-row-open" {...openProps(p)}>
        <Thumb doc={doc} className="lib-row-thumb" />
        <span className="lib-row-body">
          <span className="lib-row-top">
            <span className="lib-row-title trunc grow">
              <Highlight text={doc.title} offsets={hit?.titleMatchOffsets ?? []} />
            </span>
            {doc.reviewState === 'inbox' ? <Review /> : doc.starred && <span className="lib-row-star" title="Starred"><Icon name="star" size={12} filled /></span>}
          </span>
          <span className="lib-row-meta">
            <span className="mono">{formatDocDate(doc.date)}</span>
            <span aria-hidden="true">·</span>
            <span className="trunc">{folderLabel(doc, catalog)}</span>
            {(hit?.page || hit?.matchedNote) && <span aria-hidden="true">·</span>}
            <Page hit={hit} />
            <Flags flags={doc.flags} />
            {!hit && doc.noteCount > 0 && (
              <span className="lib-note-pill mono" title={`${doc.noteCount} ${doc.noteCount === 1 ? 'note' : 'notes'}`}>
                <Icon name="note" size={11} />
                {doc.noteCount}
              </span>
            )}
          </span>
          <span className="lib-row-foot">
            <Category doc={doc} catalog={catalog} />
            <AvatarStack people={people(doc, catalog)} />
          </span>
          {hit && (
            <span className="lib-snippet">
              <Highlight text={hit.excerpt} offsets={hit.matchOffsets} />
            </span>
          )}
        </span>
      </button>
      <SelectBox {...p} className="lib-row-select" />
    </div>
  );
}

/** Gallery: the mockup's Slate card, page framed upright on a soft well. */
export function GalleryCard(p: ItemProps) {
  const { doc, catalog } = p;
  const category = doc.categoryId ? catalog.categories.get(doc.categoryId)?.name : undefined;
  return (
    <div className={`lib-item lib-card${state(p)}`}>
      <button className="lib-card-open" {...openProps(p)}>
        <span
          className="lib-card-cover"
          onMouseMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            e.currentTarget.style.setProperty('--mx', `${e.clientX - r.left}px`);
            e.currentTarget.style.setProperty('--my', `${e.clientY - r.top}px`);
          }}
        >
          <Thumb doc={doc} className="lib-card-page" />
          {doc.flags.length > 0 && <span className="lib-card-flags"><Flags flags={doc.flags} /></span>}
        </span>
        <span className="lib-card-info">
          <span className="lib-card-title-row">
            <span className="lib-card-title trunc">{doc.title}</span>
            {doc.reviewState === 'inbox' ? <Review /> : <AvatarStack people={people(doc, catalog)} />}
          </span>
          <span className="lib-card-meta">
            <span className="mono">{doc.format} · {formatDocDate(doc.date)}</span>
            <span className="trunc">{category ?? folderLabel(doc, catalog)}</span>
          </span>
        </span>
      </button>
      <SelectBox {...p} className="lib-card-select" />
      <StarButton {...p} className="lib-card-star" />
    </div>
  );
}

/** Gallery search mode: one wide hit per document with the excerpt. */
export function HitCard(p: ItemProps) {
  const { doc, hit, catalog } = p;
  return (
    <div className={`lib-item lib-hit${state(p)}`}>
      <button className="lib-hit-open" {...openProps(p)}>
        <Thumb doc={doc} className="lib-hit-thumb" />
        <span className="lib-hit-body">
          <span className="lib-hit-top">
            <span className="lib-row-title trunc">
              <Highlight text={doc.title} offsets={hit?.titleMatchOffsets ?? []} />
            </span>
            <Page hit={hit} />
            <Category doc={doc} catalog={catalog} />
            <Flags flags={doc.flags} />
            <span className="grow" />
            <AvatarStack people={people(doc, catalog)} />
            <span className="mono subtle lib-hit-date">{formatDocDate(doc.date, 'long')}</span>
          </span>
          {hit && (
            <span className="lib-hit-excerpt">
              <Highlight text={hit.excerpt} offsets={hit.matchOffsets} />
            </span>
          )}
        </span>
      </button>
      <SelectBox {...p} className="lib-hit-select" />
    </div>
  );
}

/** List view: dense table row; in search mode the filename line becomes the excerpt. */
export function TableRow(p: ItemProps) {
  const { doc, hit, catalog } = p;
  const avatars = people(doc, catalog);
  return (
    <div className={`lib-item lib-trow${state(p)}`}>
      <button className="lib-trow-open lib-tgrid" {...openProps(p)}>
        <span className="lib-tfile">
          <Thumb doc={doc} className="lib-tthumb" />
          <span className="lib-tfile-text">
            <span className="lib-tname-row">
              <span className="lib-tname trunc">
                <Highlight text={doc.title} offsets={hit?.titleMatchOffsets ?? []} />
              </span>
            </span>
            <span className="lib-tsub">
              {doc.reviewState === 'inbox' && <Review />}
              <Page hit={hit} />
              <span className="trunc">
                {hit ? <Highlight text={hit.excerpt} offsets={hit.matchOffsets} /> : <span className="mono">{doc.originalFilename}</span>}
              </span>
              <Flags flags={doc.flags} />
            </span>
          </span>
        </span>
        <span className="lib-tcol-cat">{doc.categoryId ? <Category doc={doc} catalog={catalog} /> : <span className="subtle">Uncategorized</span>}</span>
        <span className="lib-tcol-folder muted trunc">{folderLabel(doc, catalog)}</span>
        <span className="lib-tcol-people">{avatars.length ? <AvatarStack people={avatars} /> : <span className="subtle">—</span>}</span>
        <span className="mono muted lib-tdate">{formatDocDate(doc.date, 'long')}</span>
        <span />
      </button>
      <SelectBox {...p} className="lib-trow-select" />
      <StarButton {...p} className="lib-trow-star" />
    </div>
  );
}

export interface TableHeadProps {
  allSelected: boolean;
  someSelected: boolean;
  disabled?: boolean;
  onToggleAll: () => void;
}

export function TableHead({ allSelected, someSelected, disabled, onToggleAll }: TableHeadProps) {
  return (
    <div className="lib-thead lib-tgrid">
      <span className="lib-select lib-thead-select">
        <Checkbox
          checked={allSelected}
          indeterminate={someSelected && !allSelected}
          disabled={disabled}
          aria-label={allSelected ? 'Deselect all documents' : 'Select all documents'}
          onChange={onToggleAll}
        />
      </span>
      <span aria-hidden="true">Document</span>
      <span className="lib-tcol-cat" aria-hidden="true">Category</span>
      <span className="lib-tcol-folder" aria-hidden="true">Folder</span>
      <span className="lib-tcol-people" aria-hidden="true">People</span>
      <span aria-hidden="true">Date</span>
      <span aria-hidden="true" />
    </div>
  );
}
