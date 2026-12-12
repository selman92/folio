import { useApp } from '../app/state';

/**
 * The one entry point for Scan and Add files (topbar, first-run panel).
 * ponytail: toast only; the import wave (track J) replaces this function with the picker and preview.
 */
export function requestImport(kind: 'files' | 'scan'): void {
  useApp
    .getState()
    .showToast(kind === 'scan' ? 'Scanning arrives with paper intake' : 'Importing arrives in the next build. Files will be copied, originals left untouched.');
}
