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
// @ts-expect-error the discipline counts are a standalone hook-safe JavaScript module
import { disciplineOn as disciplineOnScript } from '../../../scripts/lib/discipline.mjs';
import { homeassistantSwitchOn } from '../../notifications/channel-actions.js';
import { notificationsFileState, replyEnabledFromConfig } from '../../notifications/config.js';
import type { ReaderName, Source } from './types.js';

/** The discipline switch, typed here: the script has no declaration file (see the import above). */
const disciplineOn: (env: NodeJS.ProcessEnv, home: string) => boolean = disciplineOnScript;

/** The value a variable has in the first layer that sets it, with the source of that layer. Undefined when no layer does. */
export type ReaderLookup = (name: string) => { value: unknown; source: Source } | undefined;

export interface ReaderContext {
  /** The process environment without the switch variable. */
  env: NodeJS.ProcessEnv;
  /** The layers of the panel. A reader that combines several variables names the source of its answer from here. */
  lookup: ReaderLookup;
  /** The project directory the panel runs in. */
  cwd: string;
  /** The home directory that holds the feature's own files. */
  home: string;
}

export interface ReaderOutcome {
  on: boolean;
  /** Where the answer comes from. `default` when the answer is a rule of the code, not a file. */
  source: Source;
  /** A sentence the view adds to the state when the reader decides it. */
  note?: string;
}

/** `null` when the reader cannot tell: the panel then shows the feature's `whenUnset` state. */
export type Reader = (context: ReaderContext) => ReaderOutcome | null;

const NOTIFY_MIXED_NOTE = 'Not every section of the config file is on: the profile in use decides whether notices go out; check OMC_NOTIFY_PROFILE and the presence profiles.';

function fileOutcome(on: boolean, source: Source): ReaderOutcome {
  return { on, source: on ? source : 'default' };
}

/** The variables that name the Home Assistant channel, in the order homeassistantSwitchOn reads them. */
const HOMEASSISTANT_LISTS = ['OMC_ENABLE_TOOLS', 'OMC_CHANNEL_SOURCES'] as const;

export const READERS: Partial<Record<ReaderName, Reader>> = {
  DISCIPLINE: ({ env, home }) => fileOutcome(disciplineOn(env, home), 'other-file'),
  AUTO_MEMORY: ({ env, cwd }) => fileOutcome(autoMemoryEnabled(env, cwd), 'other-file'),
  AUTO_CHECK: () => fileOutcome(hasAutoCheckEntries(), 'config-file'),
  AUTO_CHECKPOINT: ({ env, cwd }) => ({ on: autoCheckpointsOn(cwd, env), source: 'default' }),
  REPLY_ENABLED: ({ env }) => fileOutcome(replyEnabledFromConfig(env), 'config-file'),
  // The config file only: on when a section or profile of it is on; off only when the section is off with no profile and no legacy
  // stopHookCallbacks entry on; any other layout gives no answer. With several sections that differ, the profile in use decides whether
  // notices go out, so the view says so. OMC_NOTIFY is read by the switch itself.
  NOTIFY: () => {
    const state = notificationsFileState();
    if (state === undefined) return null;
    const note = state.on && state.mixed ? NOTIFY_MIXED_NOTE : undefined;
    return { on: state.on, source: 'config-file', ...(note === undefined ? {} : { note }) };
  },
  // The channel is on through a list that names it. Each list is checked alone, by the function the channel uses, so the
  // source is the layer of the list that names it; the first list in order wins.
  HOMEASSISTANT: ({ lookup }) => {
    for (const variable of HOMEASSISTANT_LISTS) {
      const found = lookup(variable);
      if (found === undefined || typeof found.value !== 'string') continue;
      if (homeassistantSwitchOn({ [variable]: found.value })) return fileOutcome(true, found.source);
    }
    return fileOutcome(false, 'default');
  },
  // The tool group is on through OMC_HOMEASSISTANT=1, or through OMC_ENABLE_TOOLS (which the switch itself reads). A list in
  // OMC_CHANNEL_SOURCES does not switch it on. The value must be exactly '1', as in opt-in-tools.ts groupOn.
  // An explicit value is an answer of its layer, also when it is off: OMC_HOMEASSISTANT=0 in settings.json says so, not a rule of the code.
  HOMEASSISTANT_TOOLS: ({ lookup }) => {
    const found = lookup('OMC_HOMEASSISTANT');
    return { on: found !== undefined && found.value === '1', source: found?.source ?? 'default' };
  },
};
