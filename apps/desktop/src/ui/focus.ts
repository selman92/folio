/** Focus helpers shared by dialogs, the reader overlay and the app-wide shortcuts. */

const TABBABLE =
  'button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [href], [tabindex="0"]';

/** Tab stops inside `root` that can take focus now (not inert, not hidden). */
export function tabbables(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter(
    (el) => !el.closest('[inert]') && el.tabIndex >= 0 && (el.checkVisibility?.() ?? true),
  );
}

/**
 * Keeps Tab and Shift+Tab inside `roots` (taken together, in order): past the last stop focus
 * wraps to the first. Call from a keydown handler; returns true when it moved focus.
 */
export function trapTab(e: KeyboardEvent | { key: string; shiftKey: boolean; preventDefault(): void }, ...roots: (Element | null | undefined)[]): boolean {
  if (e.key !== 'Tab') return false;
  const stops = roots.flatMap((r) => (r ? tabbables(r) : []));
  if (!stops.length) return false;
  const active = document.activeElement as HTMLElement | null;
  const at = active ? stops.indexOf(active) : -1;
  const edge = e.shiftKey ? 0 : stops.length - 1;
  if (at !== -1 && at !== edge) return false;
  if (at === -1 && active && roots.some((r) => r?.contains(active))) {
    // Focus sits on a non-stop inside (the dialog box, a step heading): let Tab move on if a stop lies that way.
    const ahead = (s: HTMLElement) => !!(active.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (e.shiftKey ? stops.some((s) => !ahead(s)) : stops.some(ahead)) return false;
  }
  e.preventDefault();
  stops[e.shiftKey ? stops.length - 1 : 0].focus();
  return true;
}

/** Typing in a field: single-key and editing shortcuts must leave it alone. */
export function isTyping(target: EventTarget | null): boolean {
  const t = target as HTMLElement | null;
  if (!t?.tagName) return false;
  if (t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return true;
  if (t.tagName !== 'INPUT') return false;
  return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color'].includes((t as HTMLInputElement).type);
}

/** A modal dialog (settings, import, manage…) is open: app shortcuts must not act behind it. */
export const modalOpen = () => !!document.querySelector('.dialog[aria-modal="true"]');

/**
 * When the focused control leaves the DOM (a removed chip, a closed inline field, a batch bar that
 * went away) or turns disabled (a Save that just saved), focus would drop to <body>. This moves it
 * to the first tab stop in the nearest ancestor that is still there, so keyboard users keep their
 * place. Closed modals and a virtual list still on screen handle their own focus and are left alone.
 * ponytail: "nearest surviving group, first stop"; record sibling order if users want the next item instead.
 */
export function installFocusRescue(doc: Document = document): () => void {
  let last: HTMLElement | null = null;
  let chain: HTMLElement[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onFocusIn = (e: FocusEvent) => {
    last = e.target instanceof HTMLElement ? e.target : null;
    chain = [];
    for (let p = last?.parentElement; p; p = p.parentElement) chain.push(p);
  };

  const gone = (el: HTMLElement) => !el.isConnected || el.matches(':disabled');

  const rescue = () => {
    const lost = last;
    if (!lost || !gone(lost)) return;
    if (doc.activeElement && doc.activeElement !== doc.body) return;
    last = null;
    const modal = lost.closest<HTMLElement>('[aria-modal="true"]');
    // A disabled control in an open dialog: back to the dialog, so Tab stays trapped inside it.
    if (modal?.isConnected && lost.isConnected) return modal.focus({ preventScroll: true });
    if (modal && !modal.isConnected) return;
    // A virtual list moves focus within itself, unless the whole list went (an empty state took its place).
    if (lost.closest('[data-index]') && chain.some((a) => a.getAttribute('role') === 'list' && a.isConnected)) return;
    for (const a of chain) {
      if (!a.isConnected) continue;
      const stop = tabbables(a)[0];
      if (stop) return stop.focus({ preventScroll: true });
    }
  };

  const observer = new MutationObserver(() => {
    if (!last || !gone(last)) return;
    clearTimeout(timer);
    // After React's effects, so a dialog or overlay returning focus to its trigger wins.
    timer = setTimeout(rescue);
  });
  observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
  doc.addEventListener('focusin', onFocusIn);
  return () => {
    observer.disconnect();
    clearTimeout(timer);
    doc.removeEventListener('focusin', onFocusIn);
  };
}
