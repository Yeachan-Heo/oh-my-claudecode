/**
 * Switches that wait for a user decision (`omc whats-new`). Shared by the TypeScript feature and the dependency-free
 * standalone SessionStart hook, so both count the same entries.
 *
 * Each entry names one OMC_* switch, the value that `omc whats-new record <id> on` writes to the user's settings.json
 * `env`, and the release that added the entry. `optional` entries never ask. An entry with `requires` is blocked, not
 * offered, until its requirement is met.
 *
 * A step that adds a new OMC_* switch adds its entry here and a `whatsNew` field on its feature entry in
 * src/features/feature-panel/registry.ts, with the same env, value (the switch's `on` value), summary, since,
 * decision and requires. src/features/whats-new/__tests__/manifest-entries.test.ts fails when the two differ.
 */
export const WHATS_NEW_MANIFEST = Object.freeze([
  Object.freeze({
    id: 'OMC_REPLY_ENABLED',
    env: 'OMC_REPLY_ENABLED',
    value: 'true',
    since: '5.13.0',
    summary: 'Answer a notice in your chat app, and OMC types your reply into the Claude session that sent it.',
    decision: 'required',
    requires: 'telegram-token',
  }),
  Object.freeze({
    id: 'OMC_WISHLIST',
    env: 'OMC_WISHLIST',
    value: '1',
    since: '5.31.0',
    summary: 'Let Claude leave questions and ideas for you, keep working, and list the open questions when a session starts.',
    decision: 'required',
  }),
]);
