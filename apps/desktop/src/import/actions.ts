import { useApp } from '../app/state';

/**
 * The one entry point for Scan and Add files (topbar, first-run panel).
 * ponytail: toast only; track J replaces this with the picker (`client.pickImportPaths`), the
 * preview and `importBatch` / `importScan`.
 */
export function requestImport(kind: 'files' | 'scan'): void {
  useApp
    .getState()
    .showToast(kind === 'scan' ? 'Scanning arrives with paper intake' : 'Importing arrives in the next build. Files will be copied, originals left untouched.');
}
