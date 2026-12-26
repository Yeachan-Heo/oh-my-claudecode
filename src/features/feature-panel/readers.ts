/**
 * The second source of a switch: the state of a feature when no layer sets its variable. Each reader calls the function the
 * feature itself uses to decide, so the panel and the feature cannot disagree. The reader gets the environment without the
 * switch variable, so only the second source can answer.
 *
 * A reader that returns `null` cannot tell from what it has; the panel then shows the feature's `whenUnset` state. A reader
 * that is not in READERS is not reachable from here yet, and its feature shows `whenUnset` too.
 */

import { autoCheckpointsOn } from '../../../scripts/lib/auto-checkpoint-switch.mjs';
import { hasAutoCheckEntries } from '../../../scripts/lib/auto-check-config.mjs';
import { autoMemoryEnabled } from '../../../scripts/lib/auto-memory-store.mjs';
import { disciplineOn } from '../../../scripts/lib/discipline.mjs';
import { guardModeOf } from '../../../scripts/git-guardrails.mjs';
import { homeassistantSwitchOn } from '../../notifications/channel-actions.js';
import { replyEnabledFromConfig } from '../../notifications/config.js';
import type { ReaderName, Source } from './types.js';

export interface ReaderContext {
  /** The process environment without the switch variable. */
  env: NodeJS.ProcessEnv;
  /** The project directory the panel runs in. */
  cwd: string;
  /** The home directory that holds the feature's own files. */
  home: string;
}

export interface ReaderOutcome {
  on: boolean;
  /** Where the answer comes from. `default` when the answer is a rule of the code, not a file. */
  source: Source;
}

/** `null` when the reader cannot tell: the panel then shows the feature's `whenUnset` state. */
export type Reader = (context: ReaderContext) => ReaderOutcome | null;

function fileOutcome(on: boolean, source: Source): ReaderOutcome {
  return { on, source: on ? source : 'default' };
}

export const READERS: Partial<Record<ReaderName, Reader>> = {
  DISCIPLINE: ({ env, home }) => fileOutcome(disciplineOn(env, home), 'other-file'),
  AUTO_MEMORY: ({ env, cwd }) => fileOutcome(autoMemoryEnabled(env, cwd), 'other-file'),
  AUTO_CHECK: () => fileOutcome(hasAutoCheckEntries(), 'config-file'),
  AUTO_CHECKPOINT: ({ env, cwd }) => ({ on: autoCheckpointsOn(cwd, env), source: 'default' }),
  REPLY_ENABLED: ({ env }) => fileOutcome(replyEnabledFromConfig(env), 'config-file'),
  HOMEASSISTANT: ({ env }) => fileOutcome(homeassistantSwitchOn(env), 'shell'),
  // The guard runs in an unattended run only, and that run is found per session, which the panel does not have. With the
  // variable absent (as here) the answer is always null.
  GIT_GUARDRAILS: ({ env }) => {
    const mode = guardModeOf(env.OMC_GIT_GUARDRAILS);
    return mode === 'unattended' ? null : fileOutcome(mode === 'on', 'shell');
  },
};
