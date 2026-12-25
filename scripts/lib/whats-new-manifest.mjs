/**
 * Switches that wait for a user decision (`omc whats-new`). Shared by the TypeScript feature and the dependency-free
 * standalone SessionStart hook, so both count the same entries.
 *
 * Each entry names one OMC_* switch, the value that `omc whats-new record <id> on` writes to the user's settings.json
 * `env`, and the release that added the entry. `optional` entries never ask. An entry with `requires` is blocked, not
 * offered, until its requirement is met. A step that adds a new OMC_* switch adds its entry here.
 */
export const WHATS_NEW_MANIFEST = Object.freeze([
  Object.freeze({
    id: 'OMC_REPLY_ENABLED',
    env: 'OMC_REPLY_ENABLED',
    value: 'true',
    since: '5.13.0',
    summary: 'Reply to notifications from Telegram (needs the bot token).',
    decision: 'required',
    requires: 'telegram-token',
  }),
  Object.freeze({
    id: 'OMC_JEV',
    env: 'OMC_JEV',
    value: 'compaction',
    since: '5.13.0',
    summary:
      'Jev judgment point for context compaction. Sends the compaction context to the Jev endpoint; needs TYPESAFE_API_KEY or a loopback OMC_JEV_ENDPOINT.',
    decision: 'required',
  }),
]);
