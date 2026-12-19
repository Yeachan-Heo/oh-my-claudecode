/**
 * Switches that wait for a user decision (`omc whats-new`).
 *
 * Each entry names one OMC_* switch, the value that `omc whats-new record <id> on`
 * writes to the user's settings.json `env`, and the release that added the entry.
 * `optional` entries never ask. An entry with `requires` is blocked, not offered,
 * until its requirement is met. A step that adds a new OMC_* switch adds its entry here.
 */

export type WhatsNewDecision = 'required' | 'optional';

export type WhatsNewRequirement = 'telegram-token';

export interface WhatsNewEntry {
  readonly id: string;
  readonly env: string;
  readonly value: string;
  readonly since: string;
  readonly summary: string;
  readonly decision: WhatsNewDecision;
  readonly requires?: WhatsNewRequirement;
}

export const WHATS_NEW_MANIFEST: readonly WhatsNewEntry[] = [
  {
    id: 'OMC_REPLY_ENABLED',
    env: 'OMC_REPLY_ENABLED',
    value: 'true',
    since: '5.13.0',
    summary: 'Reply to notifications from Telegram (needs the bot token).',
    decision: 'required',
    requires: 'telegram-token',
  },
  {
    id: 'OMC_JEV',
    env: 'OMC_JEV',
    value: 'compaction',
    since: '5.13.0',
    summary: 'Jev judgment point for context compaction. Sends the compaction context to the Jev endpoint; needs TYPESAFE_API_KEY or a loopback OMC_JEV_ENDPOINT.',
    decision: 'required',
  },
];
