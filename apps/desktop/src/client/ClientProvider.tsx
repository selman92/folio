import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { DocumentClient } from './DocumentClient';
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

/** Invalidates cached queries when the library changes. */
function EventBridge({ client }: { client: DocumentClient }) {
  const qc = useQueryClient();
  useEffect(
    () =>
      client.subscribe((e) => {
        switch (e.type) {
          case 'documentsChanged':
          case 'catalogChanged':
            // ponytail: refetch everything active; narrow by key if it ever costs frames.
            void qc.invalidateQueries();
            break;
          case 'jobProgress':
            qc.setQueryData(queryKeys.jobProgress, e);
            break;
          case 'libraryStatus':
            void qc.invalidateQueries({ queryKey: queryKeys.sidebar });
            break;
        }
      }),
    [client, qc],
  );
  return null;
}
