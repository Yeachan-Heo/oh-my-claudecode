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
import { REGISTRY } from './registry.js';
import {
  getNotificationConfig,
  getReplyListenerPlatformConfig,
  notificationsFileIsJson,
  replyEnabledOf,
} from '../../notifications/config.js';
import { SECRETS_HELPER_SWITCH, SECRETS_OP_SWITCH } from '../../notifications/secrets-helper.js';
import { readProjectConfigObject } from '../../../scripts/lib/finalize-config.mjs';
import { profilesFilePath, readDocument } from '../../../scripts/provider/lib/profile.cjs';
import type { ProfilesDocument } from '../../../scripts/provider/lib/profile.cjs';
import { readProjectConfigKey, type ConfigJson, type ConfigRead } from './config-store.js';
import { TOOL_GROUP_VARIABLES } from '../whats-new/record.js';
import type { CheckName, ConfigFile, Gap, Need, NeedWhen, OnOff, Registry, Switch, SwitchId } from './types.js';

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

/**
 * The variables whose reader does not take the value 0 as set: a switch that reads only '1' as on, a flag that must be 'true', a price,
 * a budget or a count that must be above 0, or a port. For these the need is not met by 0, as the program does not use the feature then.
 * A variable read as a path, key, name or list is left out: 0 is a value of its own there.
 */
const ZERO_IS_UNSET: ReadonlySet<string> = new Set([
  'CLAUDE_CODE_REMOTE',
  'HERDR_ENV',
  'OMC_BATCH_INPUT_PRICE_PER_1M_USD',
  'OMC_BATCH_OUTPUT_PRICE_PER_1M_USD',
  'OMC_COORDINATOR_MCP_MUTATIONS',
  'OMC_DISCORD',
  'OMC_FEISHU',
  'OMC_MSGRAPH_PORT',
  'OMC_PRESSURE_WINDOW_TOKENS',
  'OMC_RUN_BUDGET_TOKENS',
  'OMC_RUN_BUDGET_USD',
  'OMC_SLACK',
  'OMC_SUBAGENT_STOP_GATE',
  'OMC_TELEGRAM',
  'OMC_WEBHOOK',
]);

/** True for a value that reads as the number 0, such as 0 or 0.0, with spaces around it allowed. */
function isZeroValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed !== '' && Number(trimmed) === 0;
}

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

/** True for a config value that holds nothing: false, 0, null, an empty text, an empty list or an empty object. */
function holdsNothing(value: unknown): boolean {
  if (value === false || value === 0 || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value as object).length === 0;
  return false;
}

/** Whether a list variable names the item. A tool group is matched without case, as in panel.ts. */
function listed(env: string, text: string | undefined, item: string, unsetItems: readonly string[] | undefined): boolean {
  if (text === undefined) return (unsetItems ?? []).includes(item);
  const group = TOOL_GROUP_VARIABLES.includes(env);
  const fold = (name: string): string => (group ? name.toLowerCase() : name);
  return text.split(',').map((part) => fold(part.trim())).includes(fold(item));
}

/** The names of an env need, with the value each one requires when the registry names one. */
export function envNeedNames(need: Extract<Need, { kind: 'env' }>): string[] {
  const values: Record<string, string> = need.values ?? {};
  return need.anyOf.map((name) => (values[name] === undefined ? name : `${name}=${values[name]}`));
}

/**
 * The need `notifications.enabled`, decided in the order getNotificationConfig reads the file. A profile named by OMC_NOTIFY_PROFILE decides
 * alone when it exists in `notificationProfiles`. Without one, an existing `notifications` section decides. Without either, the environment
 * decides, as on origin/dev, and `blockRequired` asks for the key. The need is met when the decider has `enabled: true`. An enabled profile
 * that is not named meets nothing, and the legacy `stopHookCallbacks` block never meets it. A read that fails counts as no key, and a value
 * that is null, false, 0 or empty counts as absent, as it does in getNotificationConfig.
 */
function notificationsNeedOf(context: NeedContext, file: ConfigFile, blockRequired: boolean): string[] {
  const keyOf = (path: string): unknown => {
    const read = context.config(file, path);
    return read.ok && read.present && read.value ? read.value : undefined;
  };
  const section = keyOf('notifications');
  const profilesRaw = keyOf('notificationProfiles');
  const profiles: Record<string, unknown> = isObjectValue(profilesRaw) ? profilesRaw : {};
  const enabledNames = Object.entries(profiles)
    .filter(([, profile]) => isObjectValue(profile) && profile.enabled === true)
    .map(([name]) => name);
  const hint = enabledNames.length === 0 ? '' : `, or name an enabled profile in OMC_NOTIFY_PROFILE: ${enabledNames.join(', ')}`;

  const selected = context.envValue('OMC_NOTIFY_PROFILE');
  // The same lookup as getNotificationConfig: a name that is not in the file falls through to the section below.
  const named = selected && profilesRaw ? (profilesRaw as Record<string, unknown>)[selected] : undefined;
  if (selected && named) {
    return isObjectValue(named) && named.enabled === true ? [] : [`Set notificationProfiles.${selected}.enabled to true in the config file.`];
  }
  if (section !== undefined) {
    return isObjectValue(section) && section.enabled === true ? [] : [`Set notifications.enabled to true in the config file${hint}.`];
  }
  return blockRequired ? [`Set notifications.enabled in the config file${hint}.`] : [];
}

function isObjectValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Whether the condition of a need holds: its variable has the value, or, with `not`, any other value. */
function whenHolds(when: NeedWhen, context: NeedContext): boolean {
  const actual = context.envValue(when.env);
  const holds = when.ignoreCaseAndSpace === true
    ? actual?.trim().toLowerCase() === when.value.trim().toLowerCase()
    : actual === when.value;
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

/**
 * The value of a key of the project file, `.claude/omc.jsonc` of the repository, read as omc finalize reads it. A missing file has no keys;
 * a file that cannot be read is reported as a problem.
 */
function projectConfigRead(path: string, cwd: string): ConfigRead {
  try {
    let node: unknown = readProjectConfigObject(cwd);
    for (const key of path.split('.')) {
      if (!isObjectValue(node) || !Object.hasOwn(node, key)) return { ok: true, present: false };
      node = node[key];
    }
    return { ok: true, present: true, value: node as ConfigJson };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : 'unknown error' };
  }
}

/** The keys that omc reads from the project file as well as the user file: the loader merges both. */
const PROJECT_AND_USER_PREFIXES = ['autopilot.', 'companyContext.', 'mcpServers.'];

/**
 * The read of a config need as omc reads it. An omc-jsonc key that omc reads from the project file is looked up there: `finalize.*` only
 * there (omc finalize ignores the user file), in the git top-level file that finalize reads. The loader merges `.claude/omc.jsonc` of the
 * command's own directory over the user file, and a project value that is set wins, even when it holds nothing.
 */
export function configReadOf(context: NeedContext, file: ConfigFile, path: string): ConfigRead {
  if (file !== 'omc-jsonc') return context.config(file, path);
  if (path.startsWith('finalize.')) return projectConfigRead(path, context.cwd ?? process.cwd());
  if (!PROJECT_AND_USER_PREFIXES.some((prefix) => path.startsWith(prefix))) return context.config(file, path);
  const project = readProjectConfigKey(context.cwd ?? process.cwd(), path);
  // The loader merges objects, so an empty project object leaves the user's keys in place; any other project value replaces the user's.
  const mergedOver = project.ok && project.present && isObjectValue(project.value) && holdsNothing(project.value);
  return project.ok && project.present && !mergedOver ? project : context.config(file, path);
}

function missingOf(need: Need, context: NeedContext, registry: Registry): string[] {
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
        return wanted === undefined
          ? value !== '' && !(ZERO_IS_UNSET.has(name) && isZeroValue(value)) && (need.pattern?.test(value) ?? true)
          : value === wanted;
      };
      return need.anyOf.some(holds) ? [] : [`Set ${envNeedNames(need).join(' or ')}.`];
    }
    case 'feature': {
      if (need.anyOf.some((id) => context.featureOn(id))) return [];
      const names = need.anyOf.join(' or ');
      // A feature the panel cannot see is never shown as on, so the sentence says the panel cannot tell.
      return unseenNeed(need, registry)
        ? [`Turn on ${names} first; the panel cannot see whether ${need.anyOf.length > 1 ? 'they are' : 'it is'} on.`]
        : [`Turn on ${names} first.`];
    }
    case 'listed':
      return listed(need.env, context.envValue(need.env), need.item, need.unsetItems) ? [] : [`Add ${need.item} to ${need.env}.`];
    case 'config': {
      // The sender reads this file with JSON.parse and reads a file that fails it as if it had no sections, so the key values do not decide.
      if (need.file === 'omc-config' && need.path === 'notifications.enabled' && !notificationsFileIsJson()) {
        return ['The config file .omc-config.json is not valid JSON, so OMC does not read it: remove comments and trailing commas.'];
      }
      const read = configReadOf(context, need.file, need.path);
      if (!read.ok) return [`The config key ${need.path} cannot be read.`];
      if (need.path === 'notifications.enabled') return notificationsNeedOf(context, need.file, need.blockRequired === true);
      if (read.present && !holdsNothing(read.value)) return [];
      // omc finalize reads finalize.* only from the project file, so the sentence names that file.
      const place = need.path.startsWith('finalize.') ? 'the project file .claude/omc.jsonc' : 'the config file';
      return [`Set ${need.path} in ${place}.`];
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
      const missing = members.map((member) => missingOf(member, context, registry));
      if (missing.some((sentences) => sentences.length === 0)) return [];
      return [missing.map((sentences) => sentences.join(' ')).join(' Or: ')];
    }
  }
}

/** The sentences of every need that is not met, in the order of `needs`. */
export function missingNeeds(needs: readonly Need[], context: NeedContext, registry: Registry = REGISTRY): string[] {
  return needs.flatMap((need) => missingOf(need, context, registry));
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

/**
 * The features that the active needs of a feature depend on, as alternative lists, for `requires`. A need of features alone gives one
 * list. A need that mixes features with other needs gives its list only while those other needs are unmet: then turning the features
 * off stops the feature; while one of them holds, it does not. An env need that names variables of both kinds is handled the same way.
 */
export function requiredChoices(needs: readonly Need[], context: NeedContext, registry: Registry = REGISTRY): string[][] {
  return needs.flatMap((need) => {
    if (!needActive(need, context)) return [];
    if (need.kind === 'feature') return [need.anyOf];
    if (need.kind === 'env') return envChoices(need, context, registry);
    if (need.kind !== 'any') {
      // A variable, list item or check that the switch of another feature sets: that feature carries the need.
      const ids = featureIdsOf(need, registry);
      return ids.length > 0 ? [ids] : [];
    }
    const leaves = activeLeafNeeds([need], context);
    const features = leaves.flatMap((leaf) => (leaf.kind === 'feature' ? leaf.anyOf : []));
    if (features.length === 0) return [];
    const others = leaves.filter((leaf) => leaf.kind !== 'feature');
    return others.every((leaf) => missingOf(leaf, context, registry).length > 0) ? [features] : [];
  });
}

/** The ids of the features whose switch meets a need. An option is not a feature, so its id is left out. */
function featureIdsOf(need: Need, registry: Registry): string[] {
  return switchesOf(need, registry).filter((id) => !id.startsWith('option:'));
}

/**
 * The alternatives of an env need: the features whose switches set its variables, as one list. A variable that no feature switches (a
 * value the user types, or only an option sets it) is checked on its own: the list is given only while every such variable is unmet,
 * since while one of them holds, turning the features off does not stop the need.
 */
function envChoices(need: Extract<Need, { kind: 'env' }>, context: NeedContext, registry: Registry): string[][] {
  const features = new Set<string>();
  const unswitched: Need[] = [];
  for (const name of need.anyOf) {
    const leaf: Need = { kind: 'env', anyOf: [name], ...(need.values === undefined ? {} : { values: need.values }) };
    const ids = featureIdsOf(leaf, registry);
    if (ids.length === 0) unswitched.push(leaf);
    for (const id of ids) features.add(id);
  }
  if (features.size === 0) return [];
  return unswitched.every((leaf) => missingOf(leaf, context, registry).length > 0) ? [[...features]] : [];
}

/** The variable a switch reads through `env`, `list` or `command`. */
function variableName(sw: Switch): string | undefined {
  if (sw.kind === 'env' || sw.kind === 'list') return sw.env;
  if (sw.kind === 'command') return sw.env?.env;
  return undefined;
}

/** The on/off values of a switch that writes a variable (`env`, or the variable of a `command`). Undefined for a list or a config switch. */
function onOffOf(sw: Switch): OnOff | undefined {
  if (sw.kind === 'env') return sw;
  if (sw.kind === 'command') return sw.env;
  return undefined;
}

/** Whether the switch turns on for the value: its `on`, an `onAlso` value or one of its modes. No value given: any switch. */
function acceptsValue(sw: Switch, value: string | undefined): boolean {
  if (value === undefined) return true;
  const onOff = onOffOf(sw);
  if (onOff === undefined) return false;
  return value === onOff.on || onOff.onAlso?.includes(value) === true || onOff.modes?.some((mode) => mode.value === value) === true;
}

/** The ids of the features and options (`option:<name>`) whose switch matches. */
function switchIdsWhere(registry: Registry, matches: (sw: Switch) => boolean): SwitchId[] {
  const features = registry.features.filter((feature) => matches(feature.switch)).map((feature) => feature.id);
  const options = registry.settings.flatMap((setting) =>
    setting.kind === 'option' && matches(setting.switch) ? [`option:${setting.name}`] : [],
  );
  return [...features, ...options];
}

/**
 * The switches that can meet a need by themselves: feature ids, or `option:<name>` for an option. An `env` need is met by a switch
 * only when every one of its names has such a switch (and, with `values`, the switch turns on for that value). Empty when none.
 */
export function switchesOf(need: Need, registry: Registry): SwitchId[] {
  switch (need.kind) {
    case 'feature':
      return [...need.anyOf];
    case 'listed':
      return switchIdsWhere(registry, (sw) => sw.kind === 'list' && sw.env === need.env && sw.item === need.item);
    case 'env': {
      const values: Record<string, string> = need.values ?? {};
      const ids = new Set<SwitchId>();
      for (const name of need.anyOf) {
        const found = switchIdsWhere(registry, (sw) => variableName(sw) === name && acceptsValue(sw, values[name]));
        if (found.length === 0) return [];
        for (const id of found) ids.add(id);
      }
      return [...ids];
    }
    case 'config':
      return switchIdsWhere(registry, (sw) => sw.kind === 'config' && sw.file === need.file && sw.path === need.path);
    case 'check':
      return need.name === 'reply-listening' ? ['reply-enabled'] : [];
    case 'any':
      return [...new Set(need.of.flatMap((member) => switchesOf(member, registry)))];
    default:
      return [];
  }
}

/**
 * Whether the panel cannot see a feature's state: its switch is a manual one with no variable. The user turns such a feature on by
 * hand, so the panel reads no value for it.
 */
function unseenFeature(registry: Registry, id: string): boolean {
  const feature = registry.features.find((candidate) => candidate.id === id);
  return feature?.switch.kind === 'manual' && feature.switch.env === undefined;
}

/** A feature need that the panel cannot check: every feature it names is one the panel cannot see. */
function unseenNeed(need: Extract<Need, { kind: 'feature' }>, registry: Registry): boolean {
  return need.anyOf.length > 0 && need.anyOf.every((id) => unseenFeature(registry, id));
}

/** The gaps of one need that generic rules give: `switch` when a switch can meet it, else `missing`. */
function gapsByKind(need: Need, texts: readonly string[], registry: Registry): Gap[] {
  const anyOf = switchesOf(need, registry);
  return texts.map((text): Gap => (anyOf.length > 0 ? { kind: 'switch', text, anyOf } : { kind: 'missing', text }));
}

/**
 * The gaps of one need, with the kind of each: `unchecked` when the panel cannot see it, `switch` when a switch can meet it, else
 * `missing`. The text of each gap is the sentence `missingOf` gives, so `gapsOf(...).map(g => g.text)` equals `missingNeeds`.
 */
export function gapsOf(need: Need, context: NeedContext, registry: Registry): Gap[] {
  if (!needActive(need, context)) return [];
  const texts = missingOf(need, context, registry);
  if (texts.length === 0) return [];
  switch (need.kind) {
    case 'program': {
      // A version is never checked here: a program that is found but needs a version is unchecked.
      const found = need.anyOf.some((name) => findOnPath(name, context.processEnv) !== null);
      return [{ kind: found ? 'unchecked' : 'missing', text: texts[0] }];
    }
    case 'command': {
      // The run is never seen by the panel; a check of the command gives its own gaps.
      const checks = need.check === undefined ? [] : gapsOf({ kind: 'check', name: need.check }, context, registry);
      return [{ kind: 'unchecked', text: texts[0] }, ...checks];
    }
    case 'check':
      return checkResult(need.name, context).met === null
        ? [{ kind: 'unchecked', text: texts[0] }]
        : gapsByKind(need, texts, registry);
    case 'any': {
      const members = need.of.filter((member) => needActive(member, context));
      const memberGaps = members.flatMap((member) => gapsOf(member, context, registry));
      if (memberGaps.some((gap) => gap.kind === 'unchecked')) return [{ kind: 'unchecked', text: texts[0] }];
      if (memberGaps.some((gap) => gap.kind === 'switch')) return [{ kind: 'switch', text: texts[0], anyOf: switchesOf(need, registry) }];
      return [{ kind: 'missing', text: texts[0] }];
    }
    case 'feature':
      // The user turns such a feature on by hand and the panel reads no value for it, so it blocks nothing.
      return unseenNeed(need, registry) ? [{ kind: 'unchecked', text: texts[0] }] : gapsByKind(need, texts, registry);
    case 'platform':
    case 'node':
      return texts.map((text): Gap => ({ kind: 'missing', text }));
    default:
      return gapsByKind(need, texts, registry);
  }
}

/** The gaps of every need that is not met, in the order of `needs`. `missingNeeds` gives their texts. */
export function missingGaps(needs: readonly Need[], context: NeedContext, registry: Registry): Gap[] {
  return needs.flatMap((need) => gapsOf(need, context, registry));
}
