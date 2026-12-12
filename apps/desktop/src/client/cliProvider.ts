import type { DocumentClient } from './DocumentClient';
import type { CliPreset, Settings } from './generated';

/**
 * ponytail: local stand-in for the host-only operation another track adds to `DocumentClient.ts`
 * and `tauriClient.ts` (same name and request shape). Delete this file at merge and import from the contract.
 */
export interface EnableCliProviderRequest {
  cliPreset: CliPreset;
  cliCommand: string;
}

export type CliProviderClient = DocumentClient & {
  /**
   * Turns the CLI agent on. The host shows a native confirmation naming the exact command and
   * rejects with a FolioError if the user declines; `updateSettings` can no longer enable it.
   */
  enableCliProvider(req: EnableCliProviderRequest): Promise<Settings>;
};
