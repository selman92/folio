import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useApp } from '../app/state';
import { isFolioError, mutationId, queryKeys, useClient, type DocumentChange, type DocumentRecord } from '../client';

/**
 * Saves changes against the version on screen, then toasts with Undo. On a version conflict it
 * shows the current record instead and says so; it never retries over someone else's change.
 * Resolves true when the change was saved.
 */
export function useUpdateDocument() {
  const client = useClient();
  const qc = useQueryClient();
  return useCallback(
    async (doc: DocumentRecord, changes: DocumentChange[], message: string): Promise<boolean> => {
      const { showToast } = useApp.getState();
      try {
        const res = await client.updateDocument({
          documentId: doc.id,
          expectedVersion: doc.version,
          changes,
          mutationId: mutationId(),
        });
        if (res.status === 'conflict') {
          qc.setQueryData(queryKeys.document(doc.id), res.current);
          showToast(`"${res.current.title}" changed elsewhere. Showing the latest version; your edit was not saved.`);
          return false;
        }
        qc.setQueryData(queryKeys.document(doc.id), res.document);
        showToast(message, res.undoId);
        return true;
      } catch (e) {
        showToast(isFolioError(e) ? `Could not save: ${e.message}` : 'Could not save the change');
        return false;
      }
    },
    [client, qc],
  );
}
