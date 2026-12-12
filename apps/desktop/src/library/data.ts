import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { queryKeys, useClient, type Filters, type Scope, type SortOrder } from '../client';

const LIST_PAGE = 60;
/** Plan §06: return the first 30 results before anything else. */
const SEARCH_PAGE = 30;
/** Small: typing should feel immediate (plan §08: under 100 ms to first painted hits). */
const SEARCH_DEBOUNCE_MS = 80;

export function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

interface Query { scope: Scope; filters: Filters; sort: SortOrder }

/** Browse pages, fetched by cursor as the view scrolls. */
export function useDocumentPages(q: Query, enabled: boolean) {
  const client = useClient();
  const req = { ...q, limit: LIST_PAGE };
  return useInfiniteQuery({
    // Own suffix: never share a cache entry with the single-page useDocuments() shape.
    queryKey: [...queryKeys.documents(req), 'pages'],
    queryFn: ({ pageParam }) => client.listDocuments({ ...req, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
    enabled,
  });
}

/**
 * Search pages for the debounced text. Every keystroke settles on its own cache key, so a late
 * response for an older text lands in that key and is never shown for the current one; the
 * requestId echo guards the transport against crossed replies.
 * ponytail: superseded calls still run to completion; pass an AbortSignal once the contract has cancel.
 */
export function useSearchPages(text: string, q: Query) {
  const client = useClient();
  const debounced = useDebounced(text, SEARCH_DEBOUNCE_MS);
  const req = { ...q, text: debounced, limit: SEARCH_PAGE };
  const result = useInfiniteQuery({
    queryKey: [...queryKeys.search(req), 'pages'],
    queryFn: async ({ pageParam }) => {
      const requestId = crypto.randomUUID();
      const res = await client.search({ ...req, cursor: pageParam, requestId });
      if (res.requestId !== requestId) throw new Error('search reply for another request');
      return res;
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
    enabled: debounced.length > 0,
  });
  /** True once the shown hits answer the text currently typed. */
  const settled = debounced === text && !result.isPlaceholderData && result.isSuccess;
  return { ...result, settled };
}
