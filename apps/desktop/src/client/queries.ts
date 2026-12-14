import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useClient } from './ClientProvider';
import type { FilterFacetsRequest, GetPageRequest, ListDocumentsRequest, SearchRequest } from './generated';

/** Shared cache keys, so any view's mutation (via core events) refreshes every other view. */
export const queryKeys = {
  documents: (req: ListDocumentsRequest) => ['documents', req] as const,
  filterFacets: (req: FilterFacetsRequest) => ['documents', 'filterFacets', req] as const,
  search: (req: Omit<SearchRequest, 'requestId'>) => ['search', req] as const,
  document: (id: string) => ['document', id] as const,
  page: (req: GetPageRequest) => ['page', req] as const,
  suggestion: (documentId: string) => ['suggestion', documentId] as const,
  documentReceipt: (documentId: string) => ['documentReceipt', documentId] as const,
  notes: (documentId: string) => ['notes', documentId] as const,
  sidebar: ['sidebar'] as const,
  homeSummary: ['homeSummary'] as const,
  backupStatus: ['set-backup'] as const,
  watchFolder: ['set-watch'] as const,
  mailStatus: ['set-mail'] as const,
  telegramStatus: ['set-telegram'] as const,
  jobProgress: ['jobProgress'] as const,
  /** Fetched once, then set from `mailProgress` events (see ClientProvider). */
  mailProgress: ['mailProgress'] as const,
  /** After `updateSettings`, set this key to the result so every reader updates. */
  settings: ['settings'] as const,
};

/** The running mail import, or the last one since Folio started; null before any. */
export function useMailProgress() {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.mailProgress, queryFn: () => client.getMailProgress(), staleTime: Infinity });
}

export function useDocuments(req: ListDocumentsRequest) {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.documents(req), queryFn: () => client.listDocuments(req), placeholderData: keepPreviousData });
}

export function useFilterFacets(req: FilterFacetsRequest, enabled = true) {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.filterFacets(req),
    queryFn: () => client.getFilterFacets(req),
    placeholderData: keepPreviousData,
    enabled,
  });
}

/** Superseded requests are dropped by the cache key; `requestId` is set per call. */
export function useSearch(req: Omit<SearchRequest, 'requestId'>, enabled = true) {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.search(req),
    queryFn: () => client.search({ ...req, requestId: crypto.randomUUID() }),
    enabled: enabled && req.text.trim().length > 0,
    placeholderData: keepPreviousData,
  });
}

export function useDocument(id: string | null) {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.document(id ?? ''), queryFn: () => client.getDocument(id!), enabled: !!id });
}

export function usePage(req: GetPageRequest | null) {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.page(req!),
    queryFn: () => client.getPage(req!),
    enabled: !!req,
    placeholderData: (prev) => (prev && req && prev.revisionId === req.revisionId && prev.page === req.page ? prev : undefined),
  });
}

export function useSuggestion(documentId: string | null) {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.suggestion(documentId ?? ''), queryFn: () => client.getSuggestion(documentId!), enabled: !!documentId });
}

export function useDocumentReceipt(documentId: string | null) {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.documentReceipt(documentId ?? ''),
    queryFn: () => client.getDocumentReceipt(documentId!),
    enabled: !!documentId,
  });
}

export function useNotes(documentId: string | null) {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.notes(documentId ?? ''), queryFn: () => client.listNotes(documentId!), enabled: !!documentId });
}

export function useSidebar() {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.sidebar, queryFn: () => client.getSidebar() });
}

export function useHomeSummary() {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.homeSummary, queryFn: () => client.getHomeSummary() });
}

export function useSettings() {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.settings, queryFn: () => client.getSettings(), staleTime: Infinity });
}

/** ID -> entity lookups for rendering names, colours and avatars from record IDs. */
export function useCatalog() {
  const { data } = useSidebar();
  return useMemo(() => {
    const index = <T extends { id: string }>(list: T[] = []) => new Map(list.map((x) => [x.id, x]));
    return {
      folders: index(data?.folders),
      categories: index(data?.categories),
      tags: index(data?.tags),
      people: index(data?.people),
      savedViews: index(data?.savedViews),
    };
  }, [data]);
}
