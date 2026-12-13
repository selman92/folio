import { useEffect, useMemo, useState } from 'react';
import { useApp } from '../app/state';
import { mutationId, useCatalog, useClient, type ParsedReceipt, type ReceiptItem, type ReceiptProgress } from '../client';
import { categoryOptions } from '../inspector/names';
import { TITLE_LANGUAGES } from '../settings/AiSection';
import { Button, CategoryPill, Dialog, Icon, IconButton, OptionMenu } from '../ui';
import { closeFlow, errorText, openFlow, toast, type Flow } from './actions';
import { buildReceiptSvg, renderReceiptPngBase64 } from './receiptArt';
import './receipt.css';

const NONE = '__none';
/** The core's limit on photos per receipt. */
const MAX_PHOTOS = 20;
const TRANSLATE_KEY = 'folio.receiptTranslateTo';
const englishName = (label: string) => /\(([^)]+)\)$/.exec(label)?.[1] ?? label;
/** Languages a receipt can be printed in or translated to, by English name. */
const RECEIPT_LANGUAGES = [
  ...TITLE_LANGUAGES.filter((l) => l.code),
  { code: 'bg', label: 'Български (Bulgarian)' },
  { code: 'uk', label: 'Українська (Ukrainian)' },
  { code: 'sr', label: 'Српски (Serbian)' },
  { code: 'mk', label: 'Македонски (Macedonian)' },
  { code: 'el', label: 'Ελληνικά (Greek)' },
  { code: 'hi', label: 'हिन्दी (Hindi)' },
  { code: 'fa', label: 'فارسی (Persian)' },
  { code: 'th', label: 'ไทย (Thai)' },
  { code: 'ta', label: 'தமிழ் (Tamil)' },
  { code: 'te', label: 'తెలుగు (Telugu)' },
].sort((a, b) => englishName(a.label).localeCompare(englishName(b.label)));
const languageLabel = (code: string) => RECEIPT_LANGUAGES.find((l) => l.code === code)?.label ?? code;
const fileName = (p: string) => p.split(/[\\/]/).pop() || p;

function storedTranslateTo(): string {
  try {
    const v = localStorage.getItem(TRANSLATE_KEY) ?? '';
    return RECEIPT_LANGUAGES.some((l) => l.code === v) ? v : '';
  } catch {
    return '';
  }
}

function saveTranslateTo(code: string): void {
  try {
    if (code) localStorage.setItem(TRANSLATE_KEY, code);
    else localStorage.removeItem(TRANSLATE_KEY);
  } catch {
    // storage unavailable
  }
}

function parserLabel(parser: string): string {
  if (parser === 'cli:claude') return 'Parsed by Claude Code';
  if (parser === 'cli:codex') return 'Parsed by Codex';
  if (parser.startsWith('cli:')) return 'Parsed by AI agent';
  return 'Parsed locally (enable Claude Code or Codex in Settings for smarter receipt cleanup)';
}

/** OCR script models, as the core names them. */
const SCRIPTS: Record<string, string> = {
  latin: 'Latin', cyrillic: 'Cyrillic', eslav: 'Cyrillic', el: 'Greek', arabic: 'Arabic', korean: 'Korean',
  cjk: 'Chinese/Japanese', devanagari: 'Devanagari', th: 'Thai', ta: 'Tamil', te: 'Telugu',
};

function agentName(parser: string | null): string {
  if (parser === 'cli:claude') return 'Claude Code';
  if (parser === 'cli:codex') return 'Codex';
  return 'The AI agent';
}

const clock = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** A progress event and when it arrived. */
type Step = ReceiptProgress & { at: number };

/**
 * Live parse progress: a row per photo (its recognised lines printing in under the latest one),
 * then the structuring step with a timer. Heights are fixed, so updates never move the footer.
 */
function ParseProgress({ paths, steps, translateTo }: { paths: string[]; steps: Record<number, Step>; translateTo: string }) {
  const step = steps[0];
  const structuring = step?.stage === 'structuring';
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!structuring) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [structuring]);
  const elapsed = structuring ? Math.max(0, now - step.at) : 0;
  const lang = translateTo ? englishName(languageLabel(translateTo)) : '';
  const notes = [
    'Finding products and prices…',
    ...(paths.length > 1 ? ['Merging the overlapping photos…'] : []),
    ...(lang ? [`Translating products to ${lang}…`] : []),
    'Reading the store, date and payment…',
    'Checking that the items add up to the total…',
  ];

  const all = Object.values(steps).sort((a, b) => a.at - b.at);
  const latest = all[all.length - 1];
  const lastRead = all.filter((s) => s.stage === 'read').pop();
  const previewAt = lastRead?.photo ?? 1;
  const linesWord = (n: number) => `${n} ${n === 1 ? 'line' : 'lines'}`;
  const said = !latest
    ? `Reading ${paths.length > 1 ? `${paths.length} photos` : 'the receipt'}`
    : latest.stage === 'reading'
      ? `Reading photo ${latest.photo} of ${latest.photos}`
      : latest.stage === 'read'
        ? `Photo ${latest.photo} read: ${latest.lines ? linesWord(latest.lines) : 'no text found'}`
        : latest.stage === 'structuring'
          ? `${agentName(latest.parser)} is structuring the receipt`
          : 'Structuring the receipt';

  return (
    <div className="rcpt-progress">
      <p className="sr-only" role="status" aria-live="polite">{said}</p>
      <ol className="rcpt-steps" aria-label="Progress">
        {paths.map((p, i) => {
          const s = steps[i + 1];
          const state = s?.stage === 'read' || step ? 'done' : s?.stage === 'reading' || (!latest && i === 0) ? 'active' : 'waiting';
          const detail =
            state === 'waiting' ? 'waiting'
            : state === 'active' ? 'reading…'
            : s?.stage !== 'read' ? 'read'
            : !s.lines ? 'no text found'
            : [linesWord(s.lines), s.script && (SCRIPTS[s.script] ?? s.script)].filter(Boolean).join(' · ');
          return (
            <li key={p} className="rcpt-step" data-state={state}>
              <div className="rcpt-step-row">
                <StepMark state={state} />
                <span className="rcpt-step-text">Photo {i + 1} · {detail}</span>
                <span className="rcpt-step-file" title={p}>{fileName(p)}</span>
              </div>
              {i + 1 === previewAt && (
                <div key={lastRead?.at ?? 0} className="rcpt-step-paper" data-empty={lastRead ? undefined : ''}>
                  {lastRead?.preview.slice(0, 4).map((line, j) => <span key={j}>{line}</span>)}
                </div>
              )}
            </li>
          );
        })}
        <li className="rcpt-step" data-state={step ? 'active' : 'waiting'}>
          <div className="rcpt-step-row">
            <StepMark state={step ? 'active' : 'waiting'} />
            <span className="rcpt-step-text">
              {structuring
                ? `${agentName(step.parser)} is structuring ${linesWord(step.lines)}${lang ? ` and translating to ${lang}` : ''}…`
                : step
                  ? `Structuring ${linesWord(step.lines)} locally…`
                  : 'Find products and prices'}
            </span>
            {structuring && <span className="rcpt-step-clock">{clock(elapsed)}</span>}
          </div>
          <p key={Math.floor(elapsed / 4000)} className="rcpt-step-note">{structuring ? notes[Math.floor(elapsed / 4000) % notes.length] : '\u00a0'}</p>
        </li>
      </ol>
    </div>
  );
}

function StepMark({ state }: { state: string }) {
  return state === 'done' ? (
    <span className="rcpt-step-mark"><Icon name="check" size={13} /></span>
  ) : (
    <span className="rcpt-step-mark"><span className={`imp-dot${state === 'active' ? ' is-working' : ''}`} /></span>
  );
}

function sumItemPrices(items: ReceiptItem[]): string {
  const total = items.reduce((acc, it) => {
    const n = Number.parseFloat(it.price.replace(',', '.'));
    return Number.isFinite(n) ? acc + n : acc;
  }, 0);
  return total.toFixed(2);
}

/**
 * Scan Receipt flow: OCRs & parses picked supermarket/store receipt photo(s), renders a live
 * mockup-style receipt preview alongside an editable product/price form, and saves the
 * generated receipt as the visible document while preserving the original photo as source.
 */
export function ReceiptScanDialog({ flow }: { flow: Extract<Flow, { step: 'receipt' }> }) {
  const client = useClient();
  const catalog = useCatalog();
  const [key] = useState(mutationId);
  // Several photos are one long receipt, top to bottom; parse and save use this list.
  const [paths, setPaths] = useState(flow.paths);
  const [translateTo, setTranslateTo] = useState(storedTranslateTo);
  // Not persisted: each receipt starts on auto-detect.
  const [sourceLanguage, setSourceLanguage] = useState('');
  const [steps, setSteps] = useState<Record<number, Step>>({});
  const [draft, setDraft] = useState<ParsedReceipt | null>(null);
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [parsing, setParsing] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  // Auto-select an existing Receipt / Fiş category once catalog is available.
  useEffect(() => {
    if (categoryId !== null) return;
    const match = [...catalog.categories.values()].find((c) => /^(receipts?|fi[sş]|makbuz)$/i.test(c.name.trim()));
    if (match) setCategoryId(match.id);
  }, [catalog.categories, categoryId]);

  useEffect(() => {
    let cancelled = false;
    setParsing(true);
    setError('');
    // A new parse replaces the draft; a failure then shows the photo list to fix it.
    setDraft(null);
    setSteps({});
    const requestId = mutationId();
    const off = client.subscribe((e) => {
      if (e.type === 'receiptProgress' && e.requestId === requestId && !cancelled)
        setSteps((s) => ({ ...s, [e.photo]: { ...e, at: Date.now() } }));
    });
    void client
      .parseReceipt({ paths, translateTo: translateTo || undefined, sourceLanguage: sourceLanguage || undefined, requestId })
      .then((res) => {
        if (cancelled) return;
        setDraft(res);
        setParsing(false);
      })
      .catch((e) => {
        if (cancelled) return;
        setParsing(false);
        setError(errorText('Could not parse this receipt', e));
      });
    return () => {
      cancelled = true;
      off();
    };
  }, [client, paths, translateTo, sourceLanguage, attempt]);

  const previewUrl = useMemo(() => {
    if (!draft) return '';
    const { svg } = buildReceiptSvg(draft);
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }, [draft]);

  const update = (patch: Partial<ParsedReceipt>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const updateItem = (index: number, patch: Partial<ReceiptItem>) =>
    setDraft((d) => (d ? { ...d, items: d.items.map((it, i) => (i === index ? { ...it, ...patch } : it)) } : d));
  const addItem = () =>
    setDraft((d) => (d ? { ...d, items: [...d.items, { name: '', price: '0.00' }] } : d));
  const removeItem = (index: number) =>
    setDraft((d) => (d ? { ...d, items: d.items.filter((_, i) => i !== index) } : d));

  // Every change to the photo list re-parses (edits are discarded, as with Re-parse).
  const busy = parsing || saving;
  const movePhoto = (i: number, by: -1 | 1) =>
    setPaths((ps) => {
      const next = [...ps];
      [next[i], next[i + by]] = [next[i + by], next[i]];
      return next;
    });
  const addPhotos = async () => {
    try {
      const picked = await client.pickImportPaths('receipt');
      setPaths((ps) => {
        const next = [...new Set([...ps, ...picked])].slice(0, MAX_PHOTOS);
        return next.length === ps.length ? ps : next;
      });
    } catch (e) {
      setError(errorText('Could not add photos', e));
    }
  };
  const changeTranslateTo = (code: string) => {
    saveTranslateTo(code);
    setTranslateTo(code);
  };

  const photos = (
    <div className="rcpt-photos">
      <div className="rcpt-items-head">
        <span className="rcpt-items-title">Photos ({paths.length})</span>
        <Button icon="plus" disabled={busy || paths.length >= MAX_PHOTOS} onClick={() => void addPhotos()}>
          Add photos
        </Button>
      </div>
      <ol className="rcpt-photo-list" aria-label="Receipt photos">
        {paths.map((p, i) => (
          <li key={p} className="rcpt-photo-row">
            <span className="rcpt-photo-name" title={p}>{fileName(p)}</span>
            <IconButton icon="up" size={13} label={`Move photo ${i + 1} up`} disabled={busy || i === 0} onClick={() => movePhoto(i, -1)} />
            <IconButton
              icon="down"
              size={13}
              label={`Move photo ${i + 1} down`}
              disabled={busy || i === paths.length - 1}
              onClick={() => movePhoto(i, 1)}
            />
            <IconButton
              icon="close"
              size={13}
              label={`Remove photo ${i + 1}`}
              disabled={busy || paths.length === 1}
              onClick={() => setPaths((ps) => ps.filter((_, j) => j !== i))}
            />
          </li>
        ))}
      </ol>
      <p className="rcpt-hint">Photos are read top to bottom; overlap between them is fine.</p>
    </div>
  );

  const detected = !sourceLanguage && draft?.sourceLanguage;
  const languages = (
    <div className="rcpt-grid">
      <label className="rcpt-field">
        Receipt language
        <select
          className="rcpt-input"
          aria-label="Receipt language"
          value={sourceLanguage}
          disabled={busy}
          onChange={(e) => setSourceLanguage(e.target.value)}
        >
          <option value="">{detected ? `Auto-detect: ${languageLabel(detected)}` : 'Auto-detect'}</option>
          {RECEIPT_LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>{l.label}</option>
          ))}
        </select>
      </label>
      <label className="rcpt-field">
        Translate products to
        <select
          className="rcpt-input"
          aria-label="Translate products to"
          value={translateTo}
          disabled={busy}
          onChange={(e) => changeTranslateTo(e.target.value)}
        >
          <option value="">Don’t translate</option>
          {RECEIPT_LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>{l.label}</option>
          ))}
        </select>
      </label>
    </div>
  );

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setError('');
    try {
      const cleaned: ParsedReceipt = {
        ...draft,
        items: draft.items.filter((i) => i.name.trim() || i.price.trim()),
      };
      const renderedPngBase64 = await renderReceiptPngBase64(cleaned);
      const res = await client.importReceipt({
        sourcePaths: paths,
        receipt: cleaned,
        renderedPngBase64,
        categoryId: categoryId ?? undefined,
        targetFolderId: flow.folderId ?? undefined,
        idempotencyKey: key,
      });
      closeFlow();
      const app = useApp.getState();
      app.setScope(flow.folderId ? { kind: 'folder', id: flow.folderId } : { kind: 'library' });
      if (res.documentIds[0]) app.open(res.documentIds[0]);
      toast(`Saved receipt “${cleaned.title || cleaned.merchant}”`);
    } catch (e) {
      setSaving(false);
      setError(errorText('Could not save receipt', e));
    }
  };

  const cat = categoryId ? catalog.categories.get(categoryId) : undefined;
  const catOptions = [{ id: NONE, label: 'None' }, ...categoryOptions(catalog)];

  return (
    <Dialog
      title="Scan receipt"
      onClose={closeFlow}
      wide
      className="rcpt-dialog"
      footer={
          <>
            {error && <p className="imp-error grow" role="alert">{error}</p>}
            {!parsing && draft && (
              <Button disabled={saving} onClick={() => setAttempt((a) => a + 1)}>
                Re-parse
              </Button>
            )}
            <Button onClick={closeFlow}>Cancel</Button>
            {!parsing && !draft && (
              <Button onClick={() => openFlow({ step: 'scan', paths })}>
                Import as regular scan
              </Button>
            )}
            <Button
              variant="accent"
              icon="check"
              disabled={parsing || saving || !draft}
              onClick={() => void save()}
            >
              {saving ? 'Saving…' : 'Confirm & save receipt'}
            </Button>
          </>
        }
      >
        {parsing ? (
          <div className="rcpt-loading">
            <span className="rcpt-loading-head">
              <Icon name="spark" size={16} />
              {steps[0] ? 'Making sense of the receipt…' : `Reading ${paths.length > 1 ? `${paths.length} photos` : 'receipt'}…`}
            </span>
            <ParseProgress paths={paths} steps={steps} translateTo={translateTo} />
          </div>
        ) : !draft ? (
          <div className="rcpt-loading">
            <p>
              Folio couldn’t read a receipt from {paths.length > 1 ? 'these photos' : 'this file'}. You can change the
              photos, try again, or import {paths.length > 1 ? 'them' : 'it'} as a regular scan instead.
            </p>
            {photos}
            {languages}
            <Button onClick={() => setAttempt((a) => a + 1)}>Try again</Button>
          </div>
        ) : (
          <div className="rcpt-split">
            <div className="rcpt-form">
              <div className="rcpt-banner">
                <span>
                  {draft.aiError
                    ? `The AI agent was not used: ${draft.aiError}. Parsed locally instead; press Re-parse to try the AI again.`
                    : parserLabel(draft.parser)}
                  {translateTo && draft.parser === 'rules' && !draft.aiError && '. Translating products also needs Claude Code or Codex.'}
                </span>
                {draft.parser === 'rules' && (
                  <button
                    type="button"
                    className="insp-ai-link"
                    onClick={() => {
                      closeFlow();
                      useApp.getState().openSettings('ai');
                    }}
                  >
                    AI settings →
                  </button>
                )}
              </div>

              <div className="rcpt-grid">
                <label className="rcpt-field">
                  Document name
                  <input
                    className="rcpt-input"
                    aria-label="Document name"
                    value={draft.title}
                    onChange={(e) => update({ title: e.target.value })}
                  />
                </label>

                <div className="rcpt-field">
                  <span>Category</span>
                  <OptionMenu
                    label="Receipt category"
                    searchable
                    placeholder="Choose or create category…"
                    options={catOptions}
                    value={[categoryId ?? NONE]}
                    onChange={([id]) => setCategoryId(id === NONE ? null : id)}
                    onCreate={(name) => void client.saveCategory({ name }).then((c) => setCategoryId(c.id))}
                  >
                    <button type="button" className="rcpt-input flex" aria-label={`Category: ${cat?.name ?? 'None'}`}>
                      {cat ? <CategoryPill name={cat.name} color={cat.color} /> : <span className="subtle">None</span>}
                    </button>
                  </OptionMenu>
                </div>

                <label className="rcpt-field">
                  Store / Merchant
                  <input
                    className="rcpt-input"
                    aria-label="Store or merchant"
                    value={draft.merchant}
                    onChange={(e) => update({ merchant: e.target.value })}
                  />
                </label>

                <label className="rcpt-field">
                  Branch / Location
                  <input
                    className="rcpt-input"
                    aria-label="Branch or location"
                    value={draft.subtitle ?? ''}
                    placeholder="Optional"
                    onChange={(e) => update({ subtitle: e.target.value || undefined })}
                  />
                </label>
              </div>

              <div className="rcpt-grid-3">
                <label className="rcpt-field">
                  Date
                  <input
                    className="rcpt-input mono"
                    type="date"
                    aria-label="Receipt date"
                    value={draft.date ?? ''}
                    onChange={(e) => update({ date: e.target.value || undefined })}
                  />
                </label>
                <label className="rcpt-field">
                  Currency
                  <input
                    className="rcpt-input mono"
                    aria-label="Currency"
                    value={draft.currency}
                    onChange={(e) => update({ currency: e.target.value })}
                  />
                </label>
                <label className="rcpt-field">
                  Payment
                  <input
                    className="rcpt-input"
                    aria-label="Payment method"
                    value={draft.paymentMethod ?? ''}
                    placeholder="Card, Cash…"
                    onChange={(e) => update({ paymentMethod: e.target.value || undefined })}
                  />
                </label>
              </div>

              {photos}

              {languages}

              <div className="rcpt-items-head">
                <span className="rcpt-items-title">Products ({draft.items.length})</span>
                <div className="rcpt-items-tools">
                  <Button onClick={() => update({ total: sumItemPrices(draft.items) })}>Sum items</Button>
                  <Button icon="plus" onClick={addItem}>Add product</Button>
                </div>
              </div>

              <div className="rcpt-items" role="list" aria-label="Receipt items">
                {draft.items.map((item, i) => (
                  <div key={i} className="rcpt-item-row" role="listitem">
                    <input
                      className="rcpt-input"
                      aria-label={`Product ${i + 1} name`}
                      placeholder="Product name"
                      value={item.name}
                      onChange={(e) => updateItem(i, { name: e.target.value })}
                    />
                    <input
                      className="rcpt-input mono"
                      aria-label={`Product ${i + 1} quantity`}
                      placeholder="Qty"
                      value={item.quantity ?? ''}
                      onChange={(e) => updateItem(i, { quantity: e.target.value || undefined })}
                    />
                    <input
                      className="rcpt-input rcpt-price"
                      aria-label={`Product ${i + 1} price`}
                      placeholder="0.00"
                      value={item.price}
                      onChange={(e) => updateItem(i, { price: e.target.value })}
                    />
                    <IconButton icon="close" size={13} label={`Remove product ${i + 1}`} onClick={() => removeItem(i)} />
                    {draft.translatedTo && (
                      <input
                        className="rcpt-input rcpt-translation"
                        aria-label={`Product ${i + 1} translation`}
                        placeholder="Translation"
                        value={item.translation ?? ''}
                        onChange={(e) => updateItem(i, { translation: e.target.value || undefined })}
                      />
                    )}
                  </div>
                ))}
              </div>

              <div className="rcpt-grid-3 rcpt-totals">
                <label className="rcpt-field">
                  Tax / KDV
                  <input
                    className="rcpt-input rcpt-price"
                    aria-label="Tax"
                    placeholder="Optional"
                    value={draft.tax ?? ''}
                    onChange={(e) => update({ tax: e.target.value || undefined })}
                  />
                </label>
                <label className="rcpt-field">
                  Discount
                  <input
                    className="rcpt-input rcpt-price"
                    aria-label="Discount"
                    placeholder="Optional"
                    value={draft.discount ?? ''}
                    onChange={(e) => update({ discount: e.target.value || undefined })}
                  />
                </label>
                <label className="rcpt-field">
                  Total
                  <input
                    className="rcpt-input rcpt-price"
                    aria-label="Total"
                    value={draft.total}
                    onChange={(e) => update({ total: e.target.value })}
                  />
                </label>
              </div>

              <p className="rcpt-source-note">
                <Icon name="shield" size={13} />
                <span>
                  Only this generated receipt is shown in Folio.{' '}
                  {paths.length > 1
                    ? `Your ${paths.length} original photos are kept privately, combined into one PDF, as its source reference.`
                    : 'Your original photo is kept privately as its source reference.'}
                </span>
              </p>
            </div>

            <div className="rcpt-preview-wrap" aria-label="Generated receipt preview">
              <span className="rcpt-preview-label">Generated receipt preview</span>
              <div className="rcpt-printer">
                <div className="rcpt-slot" aria-hidden="true" />
                <div className="rcpt-paper-stage">
                  <div className="rcpt-paper">
                    <img src={previewUrl} alt={`Generated receipt preview for ${draft.merchant}`} />
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </Dialog>
  );
}
