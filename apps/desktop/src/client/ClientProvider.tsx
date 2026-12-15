import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { renderReceiptPngBase64 } from '../import/receiptArt';
import { handleDocumentsChanged, handleDocumentStageEvent } from '../import/quickImport';
import { handleSuggestLibraryStatus, handleSuggestStageEvent } from '../inspector/suggestProgress';
import { handleBackupProgressEvent } from '../settings/backupProgress';
import type { DocumentClient } from './DocumentClient';
import type { PendingReceiptRender } from './generated';
import { queryKeys } from './queries';
import { createTauriClient, isTauri } from './tauriClient';

const ClientContext = createContext<DocumentClient | null>(null);

/**
 * Provides the DocumentClient and a TanStack Query cache that core events keep fresh.
 * Inside the desktop app the real core is always used; `client` applies in a plain browser
 * and in tests (the mock library).
 */
export function ClientProvider({ client: given, children }: { client: DocumentClient; children: ReactNode }) {
  const [client] = useState(() => (isTauri() ? createTauriClient() : given));
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false, refetchOnWindowFocus: false } } }),
  );
  return (
    <ClientContext.Provider value={client}>
      <QueryClientProvider client={queryClient}>
        <EventBridge client={client} />
        {children}
      </QueryClientProvider>
    </ClientContext.Provider>
  );
}

export function useClient(): DocumentClient {
  const client = useContext(ClientContext);
  if (!client) throw new Error('useClient outside <ClientProvider>');
  return client;
}

/**
 * Runs `fn` at once, then at most once more per `ms` while calls keep coming. A bulk import
 * sends about ten change events a second; refetching on each kept the reader busy and the
 * screen seconds stale.
 */
function throttle(fn: () => void, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let again = false;
  const run = () => {
    if (timer) {
      again = true;
      return;
    }
    fn();
    timer = setTimeout(() => {
      timer = undefined;
      if (again) {
        again = false;
        run();
      }
    }, ms);
  };
  run.cancel = () => clearTimeout(timer);
  return run;
}

/** Invalidates cached queries when the library changes. */
function EventBridge({ client }: { client: DocumentClient }) {
  const qc = useQueryClient();
  useEffect(() => {
    // ponytail: refetch everything active; narrow by key if it ever costs frames.
    const all = throttle(() => void qc.invalidateQueries(), 500);
    const sidebar = throttle(() => void qc.invalidateQueries({ queryKey: queryKeys.sidebar }), 500);
    let disposed = false;
    const rendering = new Set<string>();
    const renderReceipt = async (item: PendingReceiptRender) => {
      if (disposed || rendering.has(item.documentId)) return;
      rendering.add(item.documentId);
      try {
        const renderedPngBase64 = await renderReceiptPngBase64(item.receipt);
        if (!disposed) {
          await client.finalizeReceiptRender({ documentId: item.documentId, renderedPngBase64 });
        }
      } catch {
        // Leave pending so a subsequent launch or manual action can retry.
      } finally {
        rendering.delete(item.documentId);
      }
    };

    void client.listPendingReceiptRenders?.().then(
      (items) => {
        for (const item of items) void renderReceipt(item);
      },
      () => {},
    );

    const off = client.subscribe((e) => {
      switch (e.type) {
        case 'documentsChanged':
          handleDocumentsChanged(e.documentIds);
          all();
          break;
        case 'catalogChanged':
          all();
          break;
        case 'documentStage':
          handleDocumentStageEvent(e);
          handleSuggestStageEvent(e, client, qc);
          if (e.stage === 'suggest' && e.state === 'done') sidebar();
          break;
        case 'jobProgress':
          qc.setQueryData(queryKeys.jobProgress, e);
          break;
        case 'mailProgress':
          // Newer than a first getMailProgress still on its way: that one must not overwrite it.
          void qc.cancelQueries({ queryKey: queryKeys.mailProgress });
          qc.setQueryData(queryKeys.mailProgress, e);
          break;
        case 'backupProgress':
          handleBackupProgressEvent(e);
          break;
        case 'libraryStatus':
          handleSuggestLibraryStatus(e, client, qc);
          sidebar();
          break;
        case 'receiptNeedsRender':
          void renderReceipt(e);
          break;
      }
    });
    return () => {
      disposed = true;
      off();
      all.cancel();
      sidebar.cancel();
    };
  }, [client, qc]);
  return null;
}
