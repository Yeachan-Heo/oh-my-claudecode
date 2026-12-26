/**
 * Turns the `needs` of a feature into ready sentences. A need that is met gives no sentence. Nothing here starts a program:
 * a program is looked for on PATH, and its version is left to `omc doctor`.
 *
 * Config values are never quoted: a sentence names the key, not what the file holds.
 */

import { findOnPath } from '../../../scripts/lib/browser-detect.mjs';
import { defaultRequirementMet } from '../whats-new/index.js';
import type { ConfigRead } from './config-store.js';
import type { CheckName, ConfigFile, Need } from './types.js';

export interface NeedContext {
  /** The value a variable has in the first layer that sets it; undefined when no layer does. */
  valueOf(name: string): string | undefined;
  /** The process environment, used for PATH when a program is looked for. */
  processEnv: NodeJS.ProcessEnv;
  /** Whether another feature is on. */
  featureOn(id: string): boolean;
  /** Reads one config key. */
  config(file: ConfigFile, path: string): ConfigRead;
}

/** What is missing for each check, as a sentence. */
const CHECK_TEXT: Record<CheckName, string> = {
  'telegram-token': 'Add a Telegram bot token to the notification settings.',
  'vision-model': 'Set OMC_VISION_MODEL or add a vision model to the provider profile.',
  'media-provider': 'Add a video or music model to the media config.',
};

/** Whether a check holds. `null` when the panel has no way to check it without more than reading files. */
export function checkMet(name: CheckName): boolean | null {
  switch (name) {
    case 'telegram-token':
      return defaultRequirementMet('telegram-token');
    // No check of these two is written yet.
    case 'vision-model':
    case 'media-provider':
      return null;
  }
}

function checkSentences(name: CheckName): string[] {
  const met = checkMet(name);
  if (met === true) return [];
  if (met === false) return [CHECK_TEXT[name]];
  return [`Not checked by the panel: ${CHECK_TEXT[name]}`];
}

/** True for a config value that holds nothing: false, null, an empty text, an empty list or an empty object. */
function holdsNothing(value: unknown): boolean {
  if (value === false || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value as object).length === 0;
  return false;
}

function listed(text: string | undefined, item: string, unsetItems: readonly string[] | undefined): boolean {
  if (text === undefined) return (unsetItems ?? []).includes(item);
  return text.split(',').map((part) => part.trim()).includes(item);
}

function missingOf(need: Need, context: NeedContext): string[] {
  switch (need.kind) {
    case 'program': {
      const found = need.anyOf.some((name) => findOnPath(name, context.processEnv) !== null);
      if (!found) return [`${need.anyOf.join(' or ')} is not on PATH.`];
      if (need.minVersion !== undefined) {
        return [`Version ${need.minVersion} or newer is not checked here; omc doctor checks it.`];
      }
      return [];
    }
    case 'env':
      return need.anyOf.some((name) => (context.valueOf(name) ?? '') !== '') ? [] : [`Set ${need.anyOf.join(' or ')}.`];
    case 'feature':
      return need.anyOf.some((id) => context.featureOn(id)) ? [] : [`Turn on ${need.anyOf.join(' or ')} first.`];
    case 'listed':
      return listed(context.valueOf(need.env), need.item, need.unsetItems) ? [] : [`Add ${need.item} to ${need.env}.`];
    case 'config': {
      const read = context.config(need.file, need.path);
      if (!read.ok) return [`The config key ${need.path} cannot be read.`];
      return read.present && !holdsNothing(read.value) ? [] : [`Set ${need.path} in the config file.`];
    }
    case 'command': {
      // The panel cannot see whether a started program runs, so a command is always reported.
      const sentences = [`Run \`${need.run}\`; the panel cannot see whether it is running.`];
      if (need.check !== undefined) sentences.push(...checkSentences(need.check));
      return sentences;
    }
    case 'platform':
      return need.os.includes(process.platform) ? [] : [`Works only on ${need.os.join(', ')}.`];
    case 'node': {
      const major = Number(process.versions.node.split('.')[0]);
      return major >= need.major ? [] : [`Needs Node.js ${need.major} or newer.`];
    }
    case 'check':
      return checkSentences(need.name);
  }
}

/** The sentences of every need that is not met, in the order of `needs`. */
export function missingNeeds(needs: readonly Need[], context: NeedContext): string[] {
  return needs.flatMap((need) => missingOf(need, context));
}
