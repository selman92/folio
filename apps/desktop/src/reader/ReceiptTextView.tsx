import { useMemo, useState } from 'react';
import { useApp } from '../app/state';
import { useClient, type DocumentRecord } from '../client';
import { Button, Highlight, Icon, IconButton } from '../ui';
import { formatCurrencyAmount, receiptToCsv, type StructuredReceipt } from './parseReceiptText';

function matchOffsets(text: string, term: string): [number, number][] {
  const q = term.trim();
  if (!q) return [];
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return [];
  const out: [number, number][] = [];
  for (const w of q.toLowerCase().split(/\s+/).filter((s) => s.length > 0)) {
    for (let i = lower.indexOf(w); i !== -1; i = lower.indexOf(w, i + w.length)) {
      out.push([i, i + w.length]);
    }
  }
  return out;
}

async function copyText(text: string, label: string) {
  try {
    await navigator.clipboard.writeText(text);
    useApp.getState().showToast(label);
  } catch {
    useApp.getState().showToast('Could not copy to clipboard');
  }
}

interface ReceiptItemsViewProps {
  doc: DocumentRecord;
  receipt: StructuredReceipt;
  rawText: string;
  highlightTerm: string;
  parser?: string | null;
  parsingAi?: boolean;
  onParseWithAi?: () => void;
}

/**
 * Structured archival ledger view for receipts: instant merchant + total header,
 * live item filter with dynamic filtered subtotal, crisp selectable item table,
 * and one-click Copy / CSV / Raw text / Original scan actions.
 */
export function ReceiptItemsView({
  doc,
  receipt,
  rawText,
  highlightTerm,
  parser,
  parsingAi,
  onParseWithAi,
}: ReceiptItemsViewProps) {
  const client = useClient();
  const [filter, setFilter] = useState('');
  const [showRaw, setShowRaw] = useState(false);

  const activeQuery = filter.trim();
  const highlight = activeQuery || highlightTerm;

  const filtered = useMemo(() => {
    if (!activeQuery) return receipt.items;
    const words = activeQuery.toLowerCase().split(/\s+/).filter(Boolean);
    return receipt.items.filter((it) => {
      const hay = `${it.name} ${it.quantity ?? ''} ${it.price}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [receipt.items, activeQuery]);

  const filteredSum = useMemo(() => {
    if (!activeQuery || filtered.length === 0) return null;
    let sum = 0;
    let count = 0;
    for (const it of filtered) {
      if (it.amount !== null) {
        sum += it.amount;
        count++;
      }
    }
    return count > 0 ? sum : null;
  }, [activeQuery, filtered]);

  const metaBits = [receipt.subtitle, receipt.dateTime, receipt.receiptNumber].filter(Boolean) as string[];

  return (
    <div className="rd-ledger" role="region" aria-label="Receipt items">
      <div className="rd-ledger-head">
        <div className="rd-ledger-id">
          <h3 className="rd-ledger-merchant">{receipt.merchant || doc.title}</h3>
          {metaBits.length > 0 && <p className="rd-ledger-meta mono">{metaBits.join(' · ')}</p>}
        </div>
        <div className="rd-ledger-total-box">
          {receipt.total && (
            <>
              <span className="rd-ledger-total-k">Total</span>
              <span className="rd-ledger-total-v mono">{receipt.total}</span>
            </>
          )}
          <span className="rd-ledger-count mono">
            {receipt.items.length} {receipt.items.length === 1 ? 'item' : 'items'}
          </span>
        </div>
      </div>

      <div className="rd-ledger-tools">
        {!showRaw && (
          <div className="rd-ledger-search">
            <Icon name="search" size={13} />
            <input
              type="search"
              value={filter}
              placeholder={`Filter ${receipt.items.length} items…`}
              aria-label="Filter receipt items"
              onChange={(e) => setFilter(e.target.value)}
            />
            {filter && (
              <IconButton icon="close" size={12} label="Clear item filter" onClick={() => setFilter('')} />
            )}
          </div>
        )}
        <div className="rd-ledger-actions">
          <Button className="rd-ledger-btn" onClick={() => void copyText(rawText, 'Copied receipt text')}>
            Copy text
          </Button>
          <Button className="rd-ledger-btn" onClick={() => void copyText(receiptToCsv(receipt), 'Copied receipt as CSV')}>
            Copy CSV
          </Button>
          <Button className="rd-ledger-btn" onClick={() => setShowRaw((v) => !v)}>
            {showRaw ? 'Items table' : 'Raw text'}
          </Button>
          {onParseWithAi && (
            <Button className="rd-ledger-btn" disabled={parsingAi} onClick={onParseWithAi}>
              {parsingAi ? 'Reading…' : parser?.startsWith('cli:') || parser?.startsWith('local:') ? 'Read again' : 'Read with AI'}
            </Button>
          )}
          {doc.hasSourceScan && (
            <Button className="rd-ledger-btn" onClick={() => void client.openSourceScan(doc.id)}>
              Original scan
            </Button>
          )}
        </div>
      </div>

      {showRaw ? (
        <pre className="rd-extracted-pre">
          <Highlight text={rawText} offsets={matchOffsets(rawText, highlight)} />
        </pre>
      ) : (
        <>
          {activeQuery && (
            <div className="rd-ledger-filter-bar">
              <span>
                Showing <strong className="mono">{filtered.length}</strong> of{' '}
                <span className="mono">{receipt.items.length}</span> items
              </span>
              {filteredSum !== null && (
                <span className="rd-ledger-filter-sum mono">
                  Filtered subtotal: {formatCurrencyAmount(receipt.currency, filteredSum)}
                </span>
              )}
            </div>
          )}

          {filtered.length === 0 ? (
            <p className="rd-ledger-empty">No items match “{activeQuery}”.</p>
          ) : (
            <ul className="rd-ledger-list" role="list">
              {filtered.map((it, idx) => (
                <li key={`${it.name}-${idx}`} className="rd-ledger-row">
                  <span className="rd-ledger-idx mono" aria-hidden="true">
                    {idx + 1}
                  </span>
                  <span className="rd-ledger-name-col">
                    <span className="rd-ledger-name">
                      <Highlight text={it.name} offsets={matchOffsets(it.name, highlight)} />
                    </span>
                    {it.quantity && <span className="rd-ledger-qty mono">{it.quantity}</span>}
                  </span>
                  <span className="rd-ledger-price mono">{it.price}</span>
                </li>
              ))}
            </ul>
          )}

          <div className="rd-ledger-foot">
            {receipt.subtotal && (
              <div className="rd-ledger-sum-row">
                <span>Subtotal</span>
                <span className="mono">{receipt.subtotal}</span>
              </div>
            )}
            {receipt.discount && (
              <div className="rd-ledger-sum-row">
                <span>Discount</span>
                <span className="mono">{receipt.discount}</span>
              </div>
            )}
            {receipt.tax && (
              <div className="rd-ledger-sum-row">
                <span>Tax</span>
                <span className="mono">{receipt.tax}</span>
              </div>
            )}
            {receipt.total && (
              <div className="rd-ledger-sum-row is-total">
                <span>Total</span>
                <span className="mono">{receipt.total}</span>
              </div>
            )}
            {(receipt.paymentMethod || receipt.notes.length > 0) && (
              <div className="rd-ledger-extra">
                {receipt.paymentMethod && <span className="rd-ledger-pay">{receipt.paymentMethod}</span>}
                {receipt.notes.map((n, i) => (
                  <p key={i} className="rd-ledger-note">{n}</p>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** Clean extracted text sheet for non-receipt PDFs and scanned images. */
export function ExtractedTextView({
  text,
  highlightTerm,
  canParseReceipt,
  parsingReceipt,
  onParseReceipt,
}: {
  text: string;
  highlightTerm: string;
  canParseReceipt?: boolean;
  parsingReceipt?: boolean;
  onParseReceipt?: () => void;
}) {
  const words = useMemo(() => text.trim().split(/\s+/).filter(Boolean).length, [text]);
  return (
    <div className="rd-ledger rd-extracted" role="region" aria-label="Extracted text">
      <div className="rd-ledger-tools">
        <span className="rd-extracted-meta mono">
          {words} {words === 1 ? 'word' : 'words'}
        </span>
        <div className="rd-ledger-actions">
          {canParseReceipt && onParseReceipt && (
            <Button className="rd-ledger-btn" disabled={parsingReceipt} onClick={onParseReceipt}>
              {parsingReceipt ? 'Reading…' : 'Read as receipt'}
            </Button>
          )}
          <Button className="rd-ledger-btn" onClick={() => void copyText(text, 'Copied page text')}>
            Copy text
          </Button>
        </div>
      </div>
      <pre className="rd-extracted-pre">
        <Highlight text={text} offsets={matchOffsets(text, highlightTerm)} />
      </pre>
    </div>
  );
}
