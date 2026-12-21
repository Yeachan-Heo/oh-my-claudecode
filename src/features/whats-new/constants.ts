/**
 * Switches that wait for a user decision (`omc whats-new`).
 *
 * Each entry names one OMC_* switch, the value that `omc whats-new record <id> on`
 * writes to the user's settings.json `env`, and the release that added the entry.
 * `optional` entries never ask. An entry with `requires` is blocked, not offered,
 * until its requirement is met. A step that adds a new OMC_* switch adds its entry here.
 * The manifest itself lives in scripts/lib/whats-new-manifest.mjs so the standalone
 * SessionStart hook counts the same entries without the TypeScript dependency graph.
 */

import { WHATS_NEW_MANIFEST as SHARED_WHATS_NEW_MANIFEST } from '../../../scripts/lib/whats-new-manifest.mjs';
import type { WhatsNewEntry } from './types.js';

export const WHATS_NEW_MANIFEST: readonly WhatsNewEntry[] = SHARED_WHATS_NEW_MANIFEST;
