import { useEffect, useMemo, useState } from 'react';
import { useApp } from '../app/state';
import { mutationId, useCatalog, useClient, type ParsedReceipt, type ReceiptItem } from '../client';
import { categoryOptions } from '../inspector/names';
import { Button, CategoryPill, Dialog, Icon, IconButton, OptionMenu } from '../ui';
import { closeFlow, errorText, openFlow, toast, type Flow } from './actions';
import { buildReceiptSvg, renderReceiptPngBase64 } from './receiptArt';
import './receipt.css';

const NONE = '__none';
const fileName = (p: string) => p.split(/[\\/]/).pop() || p;

function parserLabel(parser: string): string {
  if (parser === 'cli:claude') return 'Parsed by Claude Code';
  if (parser === 'cli:codex') return 'Parsed by Codex';
  if (parser.startsWith('cli:')) return 'Parsed by AI agent';
  return 'Parsed locally (enable Claude Code or Codex in Settings for smarter receipt cleanup)';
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
    void client
      .parseReceipt({ paths: flow.paths })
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
    };
  }, [client, flow.paths, attempt]);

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
        sourcePaths: flow.paths,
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
              <Button onClick={() => openFlow({ step: 'scan', paths: flow.paths })}>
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
          <div className="rcpt-loading" role="status">
            <span className="rcpt-loading-head">
              <Icon name="spark" size={16} /> Reading receipt &amp; parsing products…
            </span>
            <p className="subtle">
              Scanning {flow.paths.map(fileName).join(', ')} with OCR and structuring every product and price.
            </p>
          </div>
        ) : !draft ? (
          <div className="rcpt-loading">
            <p>Folio couldn’t read a receipt from this file. You can try again or import it as a regular scan instead.</p>
            <Button onClick={() => setAttempt((a) => a + 1)}>Try again</Button>
          </div>
        ) : (
          <div className="rcpt-split">
            <div className="rcpt-form">
              <div className="rcpt-banner">
                <span>{parserLabel(draft.parser)}</span>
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
                <span>Only this generated receipt is shown in Folio. Your original photo is kept privately as its source reference.</span>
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
