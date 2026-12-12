import type { DocumentClient } from './DocumentClient';
import { createMockClient } from './mockClient';
import { createTauriClient } from './tauriClient';

export * from './DocumentClient';
export type * from './cliProvider';
export * from './ClientProvider';
export * from './queries';
export type * from './generated';
export { createMockClient } from './mockClient';

/** `VITE_FOLIO_CLIENT=tauri` talks to the desktop core; anything else uses the mock library. */
export function createClient(): DocumentClient {
  return import.meta.env.VITE_FOLIO_CLIENT === 'tauri' ? createTauriClient() : createMockClient();
}
