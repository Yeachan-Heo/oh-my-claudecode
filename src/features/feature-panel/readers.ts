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
import { memorySwitch, type MemorySwitchName } from '../../../scripts/lib/memory-switch.cjs';
// @ts-expect-error the discipline counts are a standalone hook-safe JavaScript module
import { disciplineOn as disciplineOnScript } from '../../../scripts/lib/discipline.mjs';
import { homeassistantSwitchOn } from '../../notifications/channel-actions.js';
import { replyEnabledFromConfig } from '../../notifications/config.js';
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
  /** A sentence the panel shows with the answer, when the answer needs one to be understood. */
  note?: string;
}

/** `null` when the reader cannot tell: the panel then shows the feature's `whenUnset` state. */
export type Reader = (context: ReaderContext) => ReaderOutcome | null;

function fileOutcome(on: boolean, source: Source): ReaderOutcome {
  return { on, source: on ? source : 'default' };
}

/** The variables that name the Home Assistant channel, in the order homeassistantSwitchOn reads them. */
const HOMEASSISTANT_LISTS = ['OMC_ENABLE_TOOLS', 'OMC_CHANNEL_SOURCES'] as const;

/** The memory switches that OMC_MEMORY turns on. Their names are UMBRELLA_SWITCHES in memory-switch.cjs, the one list of them. */
type UmbrellaSwitch = Exclude<MemorySwitchName, 'memory' | 'capture'>;

/** The reader of each memory switch that OMC_MEMORY turns on. Its keys are the names in UMBRELLA_SWITCHES; a test checks that. */
export const MEMORY_READER_OF: Record<UmbrellaSwitch, ReaderName> = {
  index: 'MEMORY_INDEX',
  recall: 'MEMORY_RECALL',
  recallSearch: 'MEMORY_RECALL_SEARCH',
  history: 'MEMORY_HISTORY',
  offRecord: 'MEMORY_OFF_RECORD',
};

/** Shown when OMC_MEMORY turns a memory switch on. */
const UMBRELLA_NOTE = 'Turned on by OMC_MEMORY=1. Set its own variable to its off value to turn it off.';

/**
 * A memory switch that OMC_MEMORY turns on. The reader gets the environment without the switch's own variable, so memorySwitch
 * answers from OMC_MEMORY alone. The source is the layer that sets OMC_MEMORY; an environment value that no layer holds is the shell's.
 */
function umbrellaReader(name: UmbrellaSwitch): Reader {
  return ({ env, lookup }) => {
    const value: unknown = memorySwitch(name, env);
    const on = value === true || value === 'on';
    return on ? { ...fileOutcome(true, lookup('OMC_MEMORY')?.source ?? 'shell'), note: UMBRELLA_NOTE } : fileOutcome(false, 'default');
  };
}

/** The readers of the memory switches: one for each entry of MEMORY_READER_OF. */
function memoryReaders(): Partial<Record<ReaderName, Reader>> {
  const readers: Partial<Record<ReaderName, Reader>> = {};
  for (const [name, reader] of Object.entries(MEMORY_READER_OF) as [UmbrellaSwitch, ReaderName][]) {
    readers[reader] = umbrellaReader(name);
  }
  return readers;
}

export const READERS: Partial<Record<ReaderName, Reader>> = {
  DISCIPLINE: ({ env, home }) => fileOutcome(disciplineOn(env, home), 'other-file'),
  AUTO_MEMORY: ({ env, cwd }) => fileOutcome(autoMemoryEnabled(env, cwd), 'other-file'),
  AUTO_CHECK: () => fileOutcome(hasAutoCheckEntries(), 'config-file'),
  AUTO_CHECKPOINT: ({ env, cwd }) => ({ on: autoCheckpointsOn(cwd, env), source: 'default' }),
  REPLY_ENABLED: ({ env }) => fileOutcome(replyEnabledFromConfig(env), 'config-file'),
  // The panel does not read notices from the config file: the variable decides, and an unset one is depends. The reader is still here
  // so that a bundle turning notify off writes OMC_NOTIFY=0 rather than leaving it unset (see bundle-plan.ts).
  NOTIFY: () => null,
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
  ...memoryReaders(),
};
