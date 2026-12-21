export interface StandaloneWhatsNewEntry {
  readonly id: string;
  readonly env: string;
  readonly value: string;
  readonly since: string;
  readonly summary: string;
  readonly decision: 'required' | 'optional';
  readonly requires?: 'telegram-token';
}

export const WHATS_NEW_MANIFEST: readonly StandaloneWhatsNewEntry[];
