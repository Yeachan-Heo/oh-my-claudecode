/**
 * Turns the `needs` of a feature into ready sentences. A need that is met gives no sentence. Nothing here starts a program:
 * a program is looked for on PATH, a browser is looked for by its files, and its version is left to `omc doctor`.
 *
 * Config values are never quoted: a sentence names the key, not what the file holds. A check reads no secret value and
 * writes nothing: a file it reads is read as it is, with no pin or cache written on the way.
 */

import { findFirefox, findOnPath, findPlaywrightFirefox, isSnapFirefox, profileExecutable } from '../../../scripts/lib/browser-detect.mjs';
// @ts-expect-error browser-profiles.mjs is a standalone JavaScript module without a declaration file
import { DEFAULT_PROFILE_NAME, PLAYWRIGHT_MCP_VERSION, readBrowserProfilesSync as readBrowserProfilesScript } from '../../../scripts/lib/browser-profiles.mjs';
import { ADAPTERS, PROVIDER_NAMES, readMediaConfig } from '../../../scripts/lib/media-providers.mjs';
import { registeredBrowserProfile } from './adapters/browser.js';
import { getNotificationConfig, getReplyListenerPlatformConfig, replyEnabledOf } from '../../notifications/config.js';
import { SECRETS_HELPER_SWITCH, SECRETS_OP_SWITCH } from '../../notifications/secrets-helper.js';
import { profilesFilePath, readDocument } from '../../../scripts/provider/lib/profile.cjs';
import type { ProfilesDocument } from '../../../scripts/provider/lib/profile.cjs';
import type { ConfigRead } from './config-store.js';
import type { CheckName, ConfigFile, Need, NeedWhen } from './types.js';

export interface NeedContext {
  /** The value a variable has in the first layer that sets it; undefined when no layer does. */
  envValue(name: string): string | undefined;
  /** The process environment, used for PATH when a program is looked for. */
  processEnv: NodeJS.ProcessEnv;
  /** The project directory: its project browser profiles are read. Defaults to the process directory. */
  cwd?: string;
  /** Whether another feature is on. */
  featureOn(id: string): boolean;
  /** Reads one config key. */
  config(file: ConfigFile, path: string): ConfigRead;
}

/** The result of one check: `met` is true, false, or null when the panel cannot check it without starting a program or reading a secret. */
export interface CheckResult {
  met: boolean | null;
  /** What is missing, as an action: the sentence a missing check gives. */
  text: string;
}

/** The fields of a browser profile that a check reads (the shape normalizeProfile in browser-profiles.mjs gives). */
interface BrowserProfile {
  mode: 'managed' | 'attach';
  browser: 'chrome' | 'firefox';
  driver: 'native' | 'playwright';
  executablePath?: string;
}

/** The profiles of the project and the user config, typed here: the script has no declaration file (see the import above). */
const readBrowserProfilesSync: (cwd: string, env: NodeJS.ProcessEnv) => Map<string, BrowserProfile> = readBrowserProfilesScript;

const TELEGRAM_TEXT = 'Add a Telegram bot token and chat id to the notification settings.';
const VISION_TEXT = 'Set OMC_VISION_MODEL or add a vision model to the provider profile.';
const MEDIA_TEXT = 'Add a video or music model to the media config.';
const BROWSER_CHROME_TEXT = 'Install Chrome, Chromium or Brave, or set CHROME_PATH to a browser executable.';
const BROWSER_EXECUTABLE_TEXT = 'Set the executablePath of the browser profile to a browser executable.';
const BROWSER_FIREFOX_TEXT = `Install Firefox for Playwright: npx @playwright/mcp@${PLAYWRIGHT_MCP_VERSION} install-browser firefox.`;
const BROWSER_FIREFOX_NATIVE_TEXT = 'Install Firefox, or set the executablePath of the browser profile to a Firefox executable.';
const BROWSER_FIREFOX_SNAP_TEXT = 'Firefox from Snap cannot read the profile folder: install Firefox from the Mozilla deb package or mozilla.org, or set the driver of the browser profile to playwright.';
const BROWSER_CONFIG_TEXT = 'Fix the browser profiles in the config file.';
const MEDIA_CONFIG_TEXT = 'Fix the media settings in the config file.';
const PROFILE_CONFIG_TEXT = 'Fix the provider profiles file.';
const REPLY_TEXT = 'Turn on reply listening: set OMC_REPLY_ENABLED=true or notifications.reply.enabled.';

/** The variables a check reads as switches or paths. Their value comes from the first layer that sets them. */
const CHECK_VARIABLES = [
  'CHROME_PATH',
  'PLAYWRIGHT_BROWSERS_PATH',
  'FAL_KEY',
  'OMC_PROVIDER_PROFILE',
  'OMC_PROVIDER_PROFILES_FILE',
  'OMC_VISION_MODEL',
  'OMC_VIDEO_PROVIDER',
  'LETTA_BASE_URL',
  'LETTA_API_KEY',
  'OMC_BROWSER_PROFILE',
  'OMC_REPLY_ENABLED',
  'OMC_TELEGRAM_BOT_TOKEN',
  'OMC_TELEGRAM_NOTIFIER_BOT_TOKEN',
  'OMC_TELEGRAM_CHAT_ID',
  'OMC_TELEGRAM_NOTIFIER_CHAT_ID',
  'OMC_TELEGRAM_NOTIFIER_UID',
  SECRETS_HELPER_SWITCH,
  SECRETS_OP_SWITCH,
] as const;

/** The environment a check reads: the process environment, with the first layer's value for each variable a check reads. */
function checkEnv(context: NeedContext): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...context.processEnv };
  for (const name of CHECK_VARIABLES) {
    const value = context.envValue(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** Whether reply listening is on, by replyEnabledOf (the rule of getReplyConfig). Reads the reply section of the config file as it is. */
function replyResult(context: NeedContext, env: NodeJS.ProcessEnv): CheckResult {
  const read = context.config('omc-config', 'notifications.reply.enabled');
  const enabled = read.ok && read.present ? read.value : undefined;
  return { met: replyEnabledOf(env, { enabled }), text: REPLY_TEXT };
}

/** True when the secrets helper could hold a value the panel cannot see: the helper runs only with one of its switches. */
function helperMayAnswer(env: NodeJS.ProcessEnv): boolean {
  return env[SECRETS_HELPER_SWITCH] === '1' || env[SECRETS_OP_SWITCH] === '1';
}

/** The bot token and the chat id, from the process environment and the config file. With the helper on, a missing value is not checked. */
function telegramResult(env: NodeJS.ProcessEnv): CheckResult {
  // quiet: an unknown OMC_NOTIFY_PROFILE is reported by the notification commands, not by the panel.
  const config = getNotificationConfig(undefined, () => env, { quiet: true });
  const { telegramBotToken, telegramChatId } = getReplyListenerPlatformConfig(config);
  if (telegramBotToken && telegramChatId) return { met: true, text: TELEGRAM_TEXT };
  return { met: helperMayAnswer(env) ? null : false, text: TELEGRAM_TEXT };
}

/**
 * The profile the provider files use, by the rule of chooseProfileName in profile.cjs (not exported): OMC_PROVIDER_PROFILE,
 * then defaultProfile, then the only profile. Null when no profile is chosen.
 */
function chosenProfileName(doc: ProfilesDocument, env: NodeJS.ProcessEnv): string | null {
  const names = Object.keys(doc.profiles);
  const text = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
  const chosen = text(env.OMC_PROVIDER_PROFILE) ?? text(doc.defaultProfile) ?? (names.length === 1 ? names[0] : null);
  return chosen !== null && names.includes(chosen) ? chosen : null;
}

/**
 * Whether a vision model is set up, by the rule of vision.cjs (visionRef): OMC_VISION_MODEL must name a vision model of the
 * profile; without it, any vision model of the profile does. The file is read as it is, so nothing is pinned or written.
 * A catalog provider that a profile extends gives it no extra models, so the profile's own extraModels decide.
 */
function visionResult(env: NodeJS.ProcessEnv): CheckResult {
  let doc: ProfilesDocument | null;
  try {
    doc = readDocument(profilesFilePath(env));
  } catch {
    return { met: null, text: PROFILE_CONFIG_TEXT };
  }
  if (doc === null) return { met: false, text: VISION_TEXT };
  const chosen = chosenProfileName(doc, env);
  const input = chosen === null ? undefined : doc.profiles[chosen];
  if (input === null || typeof input !== 'object') return { met: null, text: PROFILE_CONFIG_TEXT };
  // loadProfile rejects a profile that has no model id for opus or sonnet, with or without `extends`: requireFields runs after the
  // catalog merge, and the merge adds no id (applyCatalogExtends). So such a file is not judged here.
  const tiers = (input as { models?: unknown }).models;
  const idOf = (tier: 'opus' | 'sonnet'): unknown =>
    tiers !== null && typeof tiers === 'object' ? (tiers as Record<string, { id?: unknown } | undefined>)[tier]?.id : undefined;
  const hasTierIds = [idOf('opus'), idOf('sonnet')].every((id) => typeof id === 'string' && id.trim() !== '');
  if (!hasTierIds) return { met: null, text: PROFILE_CONFIG_TEXT };
  const extra = (input as { extraModels?: unknown }).extraModels;
  const entries = extra !== null && typeof extra === 'object' ? Object.entries(extra as Record<string, unknown>) : [];
  const visionModels = entries
    .filter(([, entry]) => entry !== null && typeof entry === 'object' && (entry as { vision?: unknown }).vision === true)
    .map(([name]) => name);
  const named = (env.OMC_VISION_MODEL ?? '').trim();
  const met = named !== '' ? visionModels.includes(named) : visionModels.length > 0;
  return { met, text: VISION_TEXT };
}

/** Whether a video or music provider can run: its adapter says it is available (its model and, for fal, its key). */
function mediaResult(env: NodeJS.ProcessEnv): CheckResult {
  let config: ReturnType<typeof readMediaConfig>;
  try {
    config = readMediaConfig();
  } catch {
    return { met: null, text: MEDIA_CONFIG_TEXT };
  }
  const met = (['video', 'music'] as const).some((kind) =>
    PROVIDER_NAMES.some((name) => ADAPTERS[name].available(kind, config, env)),
  );
  return { met, text: MEDIA_TEXT };
}

/**
 * The profile the browser runs with, by the rule of chooseProfile in browser-mcp.mjs: the profile of the registered entry, then
 * OMC_BROWSER_PROFILE, then the default one.
 */
function browserProfileName(env: NodeJS.ProcessEnv): string {
  return registeredBrowserProfile() ?? (env.OMC_BROWSER_PROFILE?.trim() || DEFAULT_PROFILE_NAME);
}

/**
 * Whether the browser of the chosen profile can start, found by its files only. An attach profile needs no program. A
 * Firefox profile needs the Firefox findFirefox finds, which is not a Snap package, and a playwright Firefox profile needs Playwright's Firefox folder. A
 * Chrome-family profile needs the browser profileExecutable finds, which
 * reads CHROME_PATH first, or the executablePath of the profile.
 */
function browserResult(context: NeedContext, env: NodeJS.ProcessEnv): CheckResult {
  let profile: BrowserProfile | undefined;
  try {
    profile = readBrowserProfilesSync(context.cwd ?? process.cwd(), env).get(browserProfileName(env));
  } catch {
    return { met: null, text: BROWSER_CONFIG_TEXT };
  }
  if (profile === undefined) return { met: null, text: BROWSER_CONFIG_TEXT };
  if (profile.mode === 'attach') return { met: true, text: BROWSER_CHROME_TEXT };
  if (profile.browser === 'firefox') {
    if (profile.driver === 'native') {
      const firefox = findFirefox({ executablePath: profile.executablePath, env });
      if (firefox !== null && isSnapFirefox(firefox)) return { met: false, text: BROWSER_FIREFOX_SNAP_TEXT };
      return { met: firefox !== null, text: BROWSER_FIREFOX_NATIVE_TEXT };
    }
    return { met: findPlaywrightFirefox({ env }) !== null, text: BROWSER_FIREFOX_TEXT };
  }
  try {
    profileExecutable(profile, env);
    return { met: true, text: BROWSER_CHROME_TEXT };
  } catch {
    const text = profile.executablePath !== undefined ? BROWSER_EXECUTABLE_TEXT : BROWSER_CHROME_TEXT;
    return { met: false, text };
  }
}

/** Whether a check holds, and what is missing. */
export function checkResult(name: CheckName, context: NeedContext): CheckResult {
  const env = checkEnv(context);
  switch (name) {
    case 'telegram-token':
      return telegramResult(env);
    case 'vision-model':
      return visionResult(env);
    case 'media-provider':
      return mediaResult(env);
    case 'browser-found':
      return browserResult(context, env);
    case 'reply-listening':
      return replyResult(context, env);
  }
}

function checkSentences(name: CheckName, context: NeedContext): string[] {
  const { met, text } = checkResult(name, context);
  if (met === true) return [];
  if (met === false) return [text];
  return [`Not checked by the panel: ${text}`];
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

/** The names of an env need, with the value each one requires when the registry names one. */
export function envNeedNames(need: Extract<Need, { kind: 'env' }>): string[] {
  const values: Record<string, string> = need.values ?? {};
  return need.anyOf.map((name) => (values[name] === undefined ? name : `${name}=${values[name]}`));
}

/** Whether the condition of a need holds: its variable has the value, or, with `not`, any other value. */
function whenHolds(when: NeedWhen, context: NeedContext): boolean {
  const holds = context.envValue(when.env) === when.value;
  return when.not === true ? !holds : holds;
}

/** Whether a need's own condition holds: a need without `when` is active. */
function needActive(need: Need, context: NeedContext): boolean {
  if ((need.kind === 'env' || need.kind === 'any') && need.when !== undefined) return whenHolds(need.when, context);
  return true;
}

/** The leaves of the needs whose conditions hold. An `any` is left out while its own condition does not hold, and each of its members is left out while the member's own condition does not hold. */
export function activeLeafNeeds(needs: readonly Need[], context: NeedContext): Need[] {
  return needs.flatMap((need) => {
    if (!needActive(need, context)) return [];
    return need.kind === 'any' ? activeLeafNeeds(need.of, context) : [need];
  });
}

function missingOf(need: Need, context: NeedContext): string[] {
  // A need with a condition is not checked while the condition does not hold.
  if (!needActive(need, context)) return [];
  switch (need.kind) {
    case 'program': {
      const found = need.anyOf.some((name) => findOnPath(name, context.processEnv) !== null);
      if (!found) return [`${need.anyOf.join(' or ')} is not on PATH.`];
      if (need.minVersion !== undefined) {
        return [`Version ${need.minVersion} or newer is not checked here; omc doctor checks it.`];
      }
      return [];
    }
    case 'env': {
      const values: Record<string, string> = need.values ?? {};
      const holds = (name: string): boolean => {
        const value = context.envValue(name) ?? '';
        const wanted: string | undefined = values[name];
        return wanted === undefined ? value !== '' : value === wanted;
      };
      return need.anyOf.some(holds) ? [] : [`Set ${envNeedNames(need).join(' or ')}.`];
    }
    case 'feature':
      return need.anyOf.some((id) => context.featureOn(id)) ? [] : [`Turn on ${need.anyOf.join(' or ')} first.`];
    case 'listed':
      return listed(context.envValue(need.env), need.item, need.unsetItems) ? [] : [`Add ${need.item} to ${need.env}.`];
    case 'config': {
      const read = context.config(need.file, need.path);
      if (!read.ok) return [`The config key ${need.path} cannot be read.`];
      if (need.path === 'notifications.enabled' && need.blockRequired !== true) {
        // getNotificationConfig reads the notifications block first; without one, the environment alone turns notifications on.
        const block = context.config(need.file, 'notifications');
        if (block.ok && (!block.present || !block.value)) return [];
      }
      return read.present && !holdsNothing(read.value) ? [] : [`Set ${need.path} in the config file.`];
    }
    case 'command': {
      // The panel cannot see whether a started program runs, so a command is always reported.
      const sentences = [`Run \`${need.run}\`; the panel cannot see whether it is running.`];
      if (need.check !== undefined) sentences.push(...checkSentences(need.check, context));
      return sentences;
    }
    case 'platform':
      return need.os.includes(process.platform) ? [] : [`Works only on ${need.os.join(', ')}.`];
    case 'node': {
      const major = Number(process.versions.node.split('.')[0]);
      if (major >= need.major) return [];
      // A global name that exists here meets the need too: a flag can enable it on an older Node.
      return need.global !== undefined && need.global in globalThis ? [] : [`Needs Node.js ${need.major} or newer.`];
    }
    case 'check':
      return checkSentences(need.name, context);
    case 'any': {
      if (need.of.length === 0) throw new Error('internal: an any need lists no condition');
      // A member whose own condition does not hold is left out: it neither meets the need nor is missing.
      const members = need.of.filter((member) => needActive(member, context));
      if (members.length === 0) return [];
      const missing = members.map((member) => missingOf(member, context));
      if (missing.some((sentences) => sentences.length === 0)) return [];
      return [missing.map((sentences) => sentences.join(' ')).join(' Or: ')];
    }
  }
}

/** The sentences of every need that is not met, in the order of `needs`. */
export function missingNeeds(needs: readonly Need[], context: NeedContext): string[] {
  return needs.flatMap((need) => missingOf(need, context));
}

/**
 * The alternatives of a need on other features: each list holds the ids of one need, and one id on is enough. An `any` gives
 * one list only when all of its members are `feature` needs; a mixed `any` names no alternative.
 */
export function featureChoices(need: Need): string[][] {
  if (need.kind === 'feature') return [need.anyOf];
  if (need.kind === 'any' && need.of.length > 0 && need.of.every((member) => member.kind === 'feature')) {
    return [need.of.flatMap((member) => (member.kind === 'feature' ? member.anyOf : []))];
  }
  return [];
}
