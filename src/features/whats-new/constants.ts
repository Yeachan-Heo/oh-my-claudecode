/**
 * Switches that wait for a user decision (`omc whats-new`).
 *
 * Each entry names one OMC_* switch, the value that `omc whats-new record <id> on`
 * writes to the user's settings.json `env`, and the release that added the entry.
 * `optional` entries never ask. An entry with `requires` is blocked, not offered,
 * until its requirement is met.
 *
 * The manifest itself lives in scripts/lib/whats-new-manifest.mjs so the standalone
 * SessionStart hook counts the same entries without the TypeScript dependency graph.
 * This file only re-exports it: add an entry there, not here. A switch with an entry also
 * needs a `whatsNew` field on its feature entry in src/features/feature-panel/registry.ts,
 * with the same env, value (the switch's `on` value), summary, since, decision and requires.
 * manifest-entries.test.ts fails when the two differ.
 */

import { WHATS_NEW_MANIFEST as SHARED_WHATS_NEW_MANIFEST } from '../../../scripts/lib/whats-new-manifest.mjs';
import type { WhatsNewEntry } from './types.js';

export const WHATS_NEW_MANIFEST: readonly WhatsNewEntry[] = SHARED_WHATS_NEW_MANIFEST;
