/**
 * Turns the `needs` of a feature into ready sentences. A need that is met gives no sentence. Nothing here starts a program:
 * a program is looked for on PATH, and its version is left to `omc doctor`.
 *
 * Config values are never quoted: a sentence names the key, not what the file holds.
 */

import { createRequire } from 'node:module';
import { findOnPath } from '../../../scripts/lib/browser-detect.mjs';
import { ADAPTERS, PROVIDER_NAMES, readMediaConfig } from '../../../scripts/lib/media-providers.mjs';
import { getNotificationConfig, getReplyListenerPlatformConfig } from '../../notifications/config.js';
import { SECRETS_HELPER_SWITCH, SECRETS_OP_SWITCH } from '../../notifications/secrets-helper.js';
import type { ConfigRead } from './config-store.js';
import type { CheckName, ConfigFile, Need } from './types.js';

// The provider profile is a CommonJS file without a declaration: its one function is typed here.
const { loadProfile } = createRequire(import.meta.url)('../../../scripts/provider/lib/profile.cjs') as {
  loadProfile(
    env: NodeJS.ProcessEnv,
    options: { onWarning: (text: string) => void },
  ): { profile: { extraModels: Record<string, { vision?: unknown }> } };
};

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

/** True when the secrets helper could hold a value the panel cannot see: the helper runs only with one of its switches. */
function helperMayAnswer(env: NodeJS.ProcessEnv): boolean {
  return env[SECRETS_HELPER_SWITCH] === '1' || env[SECRETS_OP_SWITCH] === '1';
}

/** The token from the process environment and the config file. With the helper on, a missing token is not checked. */
function telegramTokenMet(env: NodeJS.ProcessEnv): boolean | null {
  const config = getNotificationConfig(undefined, () => env);
  if (getReplyListenerPlatformConfig(config).telegramBotToken) return true;
  return helperMayAnswer(env) ? null : false;
}

/**
 * Whether a vision model is set up, by the rule of vision.cjs (visionRef): OMC_VISION_MODEL must name a vision model of the
 * profile; without it, any vision model of the profile does. Null when the profile cannot be read.
 */
function visionModelMet(env: NodeJS.ProcessEnv): boolean | null {
  let profile: ReturnType<typeof loadProfile>['profile'];
  try {
    profile = loadProfile(env, { onWarning: () => {} }).profile;
  } catch (error) {
    return (error as { unconfigured?: boolean }).unconfigured === true ? false : null;
  }
  const visionModels = Object.keys(profile.extraModels).filter((name) => profile.extraModels[name].vision === true);
  const named = (env.OMC_VISION_MODEL ?? '').trim();
  if (named !== '') return visionModels.includes(named);
  return visionModels.length > 0;
}

/**
 * Whether a video or music provider can run: its adapter says it is available, which needs its model in the media config
 * and, for fal, the key. Null when the media config cannot be read.
 */
function mediaProviderMet(env: NodeJS.ProcessEnv): boolean | null {
  let config: ReturnType<typeof readMediaConfig>;
  try {
    config = readMediaConfig();
  } catch {
    return null;
  }
  return (['video', 'music'] as const).some((kind) =>
    PROVIDER_NAMES.some((name) => ADAPTERS[name].available(kind, config, env)),
  );
}

/** Whether a check holds. `null` when the panel cannot check it without starting a program or reading a secret. */
export function checkMet(name: CheckName, env: NodeJS.ProcessEnv): boolean | null {
  switch (name) {
    case 'telegram-token':
      return telegramTokenMet(env);
    case 'vision-model':
      return visionModelMet(env);
    case 'media-provider':
      return mediaProviderMet(env);
  }
}

function checkSentences(name: CheckName, env: NodeJS.ProcessEnv): string[] {
  const met = checkMet(name, env);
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
      if (need.check !== undefined) sentences.push(...checkSentences(need.check, context.processEnv));
      return sentences;
    }
    case 'platform':
      return need.os.includes(process.platform) ? [] : [`Works only on ${need.os.join(', ')}.`];
    case 'node': {
      const major = Number(process.versions.node.split('.')[0]);
      return major >= need.major ? [] : [`Needs Node.js ${need.major} or newer.`];
    }
    case 'check':
      return checkSentences(need.name, context.processEnv);
  }
}

/** The sentences of every need that is not met, in the order of `needs`. */
export function missingNeeds(needs: readonly Need[], context: NeedContext): string[] {
  return needs.flatMap((need) => missingOf(need, context));
}
