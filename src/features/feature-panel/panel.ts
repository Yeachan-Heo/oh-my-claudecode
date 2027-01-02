/**
 * The state and the changes of the feature panel. `loadPanel` reads every switch of the registry and says where its value comes
 * from. `applyChanges` writes a batch in a fixed order: settings.json first, then the config files, then the commands,
 * and every change gets its own result. The `omc features` commands in `commands/features.ts` are built on top of both.
 *
 * Values from files never reach a message or a result: an unknown value shows as `other` or `custom`, nothing more.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { bashInterceptRules } from '../../../scripts/lib/bash-intercept.mjs';
import { SWITCH_VARIABLES } from '../../../scripts/lib/memory-switch.cjs';
import { TIGHTENING_FLAGS } from '../../lib/security-config.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { ADAPTERS } from './adapters/index.js';
import {
  configFileExists,
  readConfigKey,
  readProjectConfigKey,
  removeConfigKey,
  setConfigKey,
  type ConfigJson,
  type ConfigRead,
  type ConfigValue,
} from './config-store.js';
import { GROUPS } from './groups.js';
import { featureChoices, missingGaps, missingNeeds, requiredChoices, type NeedContext } from './needs.js';
import { loadedBySettings, readsSessionLayers, REGISTRY, settingsValueSeen, variableOf } from './registry.js';
import { READERS, type ReaderOutcome } from './readers.js';
import {
  readUserSettingsEnv,
  revisionOf,
  TOOL_GROUP_VARIABLES,
  writeUserSettingsChanges,
  type EnvChange,
  type EnvChangeResult,
} from '../whats-new/index.js';
import { isRegularFile } from '../whats-new/record.js';
import type {
  AdapterName,
  Change,
  ChangeResult,
  ConfigFile,
  Effect,
  FeatureAdapter,
  FeatureEntry,
  FeatureView,
  Gap,
  Mode,
  Need,
  OnOff,
  PanelModel,
  PlannedChange,
  ReaderName,
  Registry,
  SecondSource,
  SettingEntry,
  SettingView,
  Source,
  Switch,
  SwitchId,
  SwitchView,
  ViewState,
  WhenUnset,
} from './types.js';

type ListSwitch = Extract<Switch, { kind: 'list' }>;
type ConfigSwitch = Extract<Switch, { kind: 'config' }>;
type CommandSwitch = Extract<Switch, { kind: 'command' }>;
type ManualSwitch = Extract<Switch, { kind: 'manual' }>;

/** What the panel reads and writes. `defaultDeps` is the real process; a test passes its own. */
export interface PanelDeps {
  registry: Registry;
  /** The shell variables. They win over every file. */
  env: NodeJS.ProcessEnv;
  /** The project directory: its `.claude/settings.json` and `.claude/settings.local.json` are read. */
  cwd: string;
  /** The home directory that the readers look in. */
  home: string;
  adapters: Record<AdapterName, FeatureAdapter>;
}

export function defaultDeps(): PanelDeps {
  return { registry: REGISTRY, env: process.env, cwd: process.cwd(), home: homedir(), adapters: ADAPTERS };
}

const SHELL_NOTE = 'settings.json holds another value; omc commands use the shell value.';
const DISABLED_NOTE = 'Turned off by OMC_DISABLE_TOOLS.';
const UNREADABLE_CONFIG = 'The config file cannot be read.';
const UNREADABLE_STATE = 'The state cannot be read.';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function itemsOf(text: string): string[] {
  return text
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/** The items of a list variable as the code reads them: a tool group is matched without case. */
function listItemsOf(variable: string, text: string): string[] {
  const items = itemsOf(text);
  return TOOL_GROUP_VARIABLES.includes(variable) ? items.map((item) => item.toLowerCase()) : items;
}

/** Whether a value of a list variable names the item. A value that is not text names nothing. */
function listedIn(variable: string, item: string, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const wanted = TOOL_GROUP_VARIABLES.includes(variable) ? item.toLowerCase() : item;
  return listItemsOf(variable, value).includes(wanted);
}

interface Lookup {
  value: unknown;
  source: Source;
  /** For a project layer: the project file that holds the value, e.g. `.claude/settings.json`. */
  file?: string;
}

/**
 * The layers that decide a variable: the shell, the project files, the user settings. `problem` names the user settings file when it
 * cannot be read, `projectProblem` the message of each project file that cannot be read, joined with ` and `; neither quotes the file.
 * `projectProblemFile` names those project files by their names in the project, `.claude/settings.local.json` first, joined with ` and `.
 */
interface Layers {
  problem?: string;
  projectProblem?: string;
  projectProblemFile?: string;
  lookup(name: string): Lookup | undefined;
  /** Every layer that sets the name, in the order they win. */
  all(name: string): Lookup[];
  user(name: string): unknown;
}

function projectEnv(path: string): { env: Record<string, unknown>; problem?: string } {
  if (!existsSync(path)) return { env: {} };
  // Checked before the read: reading a FIFO waits for a writer that may never come.
  if (!isRegularFile(path)) return { env: {}, problem: `settings.json is not a regular file: ${path}` };
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return { env: {}, problem: `settings.json is not valid JSON: ${path}` };
  }
  const env = (settings as { env?: unknown } | null)?.env;
  return typeof env === 'object' && env !== null && !Array.isArray(env) ? { env: env as Record<string, unknown> } : { env: {} };
}

/** The location a path names: its real place when it exists, so that a link to a user file is that user file. */
export function locationOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function layersOf(deps: PanelDeps): { session: Layers; command: Layers } {
  // In a project directory that is the home directory, the user settings file is also the project file: it is the user file, read once.
  const userFile = locationOf(join(getClaudeConfigDir(), 'settings.json'));
  const projectFile = (name: string): { env: Record<string, unknown>; problem?: string } => {
    const path = join(deps.cwd, '.claude', name);
    return locationOf(path) === userFile ? { env: {} } : projectEnv(path);
  };
  const local = projectFile('settings.local.json');
  const project = projectFile('settings.json');
  const cache = new Map<string, unknown>();
  let userProblem: string | undefined;
  const user = (name: string): unknown => {
    if (userProblem !== undefined) return undefined;
    if (!cache.has(name)) {
      try {
        cache.set(name, readUserSettingsEnv(name));
      } catch (error) {
        userProblem = errorMessage(error);
        return undefined;
      }
    }
    return cache.get(name);
  };
  // The first read of the user file decides whether it can be read at all.
  user('OMC_PANEL_PROBE');
  // An omc command reads the shell and the user settings only; the project files are read for the session layers.
  const allIn = (name: string, withProject: boolean): Lookup[] => {
    const found: Lookup[] = [];
    if (Object.hasOwn(deps.env, name)) found.push({ value: deps.env[name], source: 'shell' });
    if (withProject && Object.hasOwn(local.env, name)) found.push({ value: local.env[name], source: 'project', file: '.claude/settings.local.json' });
    if (withProject && Object.hasOwn(project.env, name)) found.push({ value: project.env[name], source: 'project', file: '.claude/settings.json' });
    const value = user(name);
    if (value !== undefined) found.push({ value, source: 'settings' });
    return found;
  };
  const problem = userProblem;
  const projectProblems = [local.problem, project.problem].filter((message): message is string => message !== undefined);
  const projectProblem = projectProblems.length === 0 ? undefined : projectProblems.join(' and ');
  const badProjectFiles = [
    ...(local.problem !== undefined ? ['.claude/settings.local.json'] : []),
    ...(project.problem !== undefined ? ['.claude/settings.json'] : []),
  ];
  const projectProblemFile = badProjectFiles.length === 0 ? undefined : badProjectFiles.join(' and ');
  return {
    session: {
      problem,
      projectProblem,
      projectProblemFile,
      lookup: (name) => allIn(name, true)[0],
      all: (name) => allIn(name, true),
      user,
    },
    command: { problem, lookup: (name) => allIn(name, false)[0], all: (name) => allIn(name, false), user },
  };
}

interface Ctx {
  deps: PanelDeps;
  /** The layers of a session feature. */
  layers: Layers;
  /** Every variable that a switch or an option of the registry names. A reader may read any of them. */
  variables: readonly string[];
  /** The layers of an omc command: no project files. See `contextFor`. */
  commandLayers: Layers;
  /** Reads a config key once per panel load. */
  config(file: ConfigFile, path: string): ConfigRead;
  /** Reads a key of the project `.claude/omc.jsonc`, which the loader merges over the user config. Read once per panel load. */
  projectConfig(path: string): ConfigRead;
}

function variablesOf(registry: Registry): string[] {
  const names = new Set<string>();
  const add = (sw: Switch): void => {
    const name = variableOf(sw);
    if (name !== undefined) names.add(name);
  };
  for (const feature of registry.features) add(feature.switch);
  for (const setting of registry.settings) {
    if (setting.kind === 'option') add(setting.switch);
  }
  return [...names];
}

function contextOf(deps: PanelDeps): Ctx {
  const cache = new Map<string, ConfigRead>();
  const once = (key: string, read: () => ConfigRead): ConfigRead => {
    let found = cache.get(key);
    if (found === undefined) {
      found = read();
      cache.set(key, found);
    }
    return found;
  };
  const layers = layersOf(deps);
  return {
    deps,
    layers: layers.session,
    variables: variablesOf(deps.registry),
    commandLayers: layers.command,
    config: (file, path) => once(`${file}\n${path}`, () => readConfigKey(file, path)),
    projectConfig: (path) => once(`project\n${path}`, () => readProjectConfigKey(deps.cwd, path)),
  };
}

/**
 * The context a feature is read in. An omc command reads settings.json and the shell, so a `cli` feature skips the project files;
 * its needs and values that the session reads take them from the session layers (see `needsOf` and `settingViewOf`).
 */
function contextFor(surface: FeatureEntry['surface'], ctx: Ctx): Ctx {
  return surface === 'cli' ? { ...ctx, layers: ctx.commandLayers } : ctx;
}

const PROJECT_NOTE = 'omc commands do not read the project settings file; they read settings.json and the shell.';

/**
 * A `both` feature whose value comes from a project file: the session uses it, the omc commands do not, so the note says so. A config
 * key is read from the project file by the omc commands too, so it has its own note (see resolveConfig).
 */
function withProjectNote(surface: FeatureEntry['surface'], sw: Switch, resolved: Resolved): Resolved {
  if (surface !== 'both' || sw.kind === 'config' || resolved.source !== 'project') return resolved;
  return { ...resolved, note: resolved.note === undefined ? PROJECT_NOTE : `${resolved.note} ${PROJECT_NOTE}` };
}

const PROJECT_PROBLEM_NOTE = 'Project settings cannot be read, so the values there are not seen.';

/** A session switch says so when a project file cannot be read: the file may hold the value that the switch shows. */
function withProjectProblemNote(layers: Layers, resolved: Resolved): Resolved {
  if (layers.projectProblem === undefined) return resolved;
  const note = `${PROJECT_PROBLEM_NOTE} ${layers.projectProblem}`;
  return { ...resolved, note: resolved.note === undefined ? note : `${resolved.note} ${note}` };
}

/**
 * The variable of the env names of a need that only settings.json or a project file meets, and that omc does not load. The session
 * sees it; a plain shell does not, so the omc commands do not either.
 */
function unloadedAmong(names: readonly string[], ctx: Ctx): string[] {
  const met = names.flatMap((name) => {
    const found = ctx.layers.lookup(name);
    if (found === undefined || typeof found.value !== 'string' || found.value === '') return [];
    return [{ name, source: found.source, value: found.value }];
  });
  // A shell value reaches the omc commands too, so the need is met for them.
  if (met.some(({ source }) => source === 'shell')) return [];
  return met.filter(({ name, value }) => !loadedBySettings(ctx.deps.registry, name, value)).map(({ name }) => name);
}

/**
 * The variables that a need of a `both` feature leaves unmet for the omc commands. An env need names them. An `any` names them too, when
 * no alternative holds otherwise: no config key of it holds. An `any` with an alternative that is neither an env nor a config need
 * names none, because that alternative cannot be read here.
 */
function unloadedInNeed(need: Need, ctx: Ctx): string[] {
  if (need.kind === 'env') return unloadedAmong(need.anyOf, ctx);
  if (need.kind !== 'any') return [];
  if (need.of.some((member) => member.kind !== 'env' && member.kind !== 'config')) return [];
  const configs: NeedContext = {
    envValue: () => undefined,
    processEnv: ctx.deps.env,
    cwd: ctx.deps.cwd,
    featureOn: () => false,
    config: ctx.config,
  };
  const configHolds = need.of.some((member) => member.kind === 'config' && missingNeeds([member], configs).length === 0);
  if (configHolds) return [];
  return unloadedAmong(need.of.flatMap((member) => (member.kind === 'env' ? member.anyOf : [])), ctx);
}

/** The variables of every need of a `both` feature that only settings.json or a project file meets, each named once, see `unloadedInNeed`. */
function unloadedNamesOf(feature: FeatureEntry, ctx: Ctx): string[] {
  if (feature.surface !== 'both') return [];
  return [...new Set(feature.needs.flatMap((need) => unloadedInNeed(need, ctx)))];
}

/** Adds the note of `unloadedNamesOf` to the switch of a `both` feature. */
function withUnloadedNote(feature: FeatureEntry, ctx: Ctx, resolved: Resolved): Resolved {
  // A switch with a value the registry does not know keeps its own diagnosis: the doctor names that value, not the plain shell.
  if (resolved.state === 'custom') return resolved;
  const names = unloadedNamesOf(feature, ctx);
  if (names.length === 0) return resolved;
  const note = `Commands in a plain shell do not see ${names.join(' and ')}; set ${names.length === 1 ? 'it' : 'them'} in the shell too.`;
  return { ...resolved, note: resolved.note === undefined ? note : `${resolved.note} ${note}` };
}

/** The state of a switch as the panel shows it. `revision` is what a change must still find in the user settings. */
interface Resolved {
  state: ViewState;
  source: Source;
  note?: string;
  mode?: string;
  canToggle: boolean;
  howTo?: string;
  revision: string;
  secondSource?: SecondSource;
}

/** The state an on/off switch has for a value: `custom` for a value the registry does not know. */
function classify(value: unknown, sw: OnOff): { state: ViewState; mode?: string } {
  if (typeof value !== 'string') return { state: 'custom' };
  const isMode = sw.modes?.some((mode) => mode.value === value) === true;
  if (value === sw.on || sw.onAlso?.includes(value) === true) return isMode ? { state: 'on', mode: value } : { state: 'on' };
  if (value === sw.off || sw.offAlso?.includes(value) === true) return { state: 'off' };
  if (isMode) return { state: 'on', mode: value };
  return { state: 'custom' };
}

/** A config switch with a variable that wins over the file: 1 and true turn it on, 0 and false off, anything else is custom. */
function booleanText(value: unknown): ViewState {
  if (value === '1' || value === 'true') return 'on';
  if (value === '0' || value === 'false') return 'off';
  return 'custom';
}

/** The environment a reader sees: the shell, and each variable of the registry as the layers give it, without the switch itself. */
function readerEnvOf(name: string, ctx: Ctx): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...ctx.deps.env };
  for (const variable of ctx.variables) {
    const found = ctx.layers.lookup(variable);
    if (found !== undefined && typeof found.value === 'string') env[variable] = found.value;
  }
  delete env[name];
  return env;
}

/** The answer of the reader of a switch. `undefined` when there is no reader; `null` when the reader does not know. */
function readerAnswer(reader: ReaderName | undefined, name: string, ctx: Ctx): ReaderOutcome | null | undefined {
  const read = reader === undefined ? undefined : READERS[reader];
  if (read === undefined) return undefined;
  return read({ env: readerEnvOf(name, ctx), lookup: (variable) => ctx.layers.lookup(variable), cwd: ctx.deps.cwd, home: ctx.deps.home });
}

const ALSO_ON_START = 'Also on through another variable';

/**
 * The readers of a feature that the code also turns on from other variables. The feature is on when the reader says on, even
 * when its own switch is 0 or the variable is not set. Each note names the variables to turn off.
 */
const ALSO_ON = {
  HOMEASSISTANT: `${ALSO_ON_START}: the homeassistant item of OMC_ENABLE_TOOLS (the switch "Home Assistant in the tool list") or of OMC_CHANNEL_SOURCES. Remove it from both lists, then turn this off again; turning it off also sets OMC_HOMEASSISTANT to 0.`,
  HOMEASSISTANT_TOOLS: `${ALSO_ON_START}: OMC_HOMEASSISTANT=1. Set OMC_HOMEASSISTANT to 0 or remove it, then turn this off again. This feature's own switch is the homeassistant item in OMC_ENABLE_TOOLS.`,
} as const;

type AlsoOnReader = keyof typeof ALSO_ON;

function isAlsoOnReader(reader: ReaderName | undefined): reader is AlsoOnReader {
  return reader !== undefined && Object.hasOwn(ALSO_ON, reader);
}

/** The second source of a switch: the reader says on. Undefined when the reader is not in ALSO_ON or does not say on. */
function secondOn(reader: ReaderName | undefined, name: string, ctx: Ctx): { source: Source; note: string } | undefined {
  if (!isAlsoOnReader(reader)) return undefined;
  const answer = readerAnswer(reader, name, ctx);
  if (answer === undefined || answer === null || !answer.on) return undefined;
  return { source: answer.source, note: ALSO_ON[reader] };
}

/**
 * The state of a switch with its own value, and the second source of its reader. A switch that its own value turns off is on
 * when the second source says on. A switch that is on keeps its state, and its note says the feature stays on after the switch
 * is turned off.
 */
function withSecondSource(own: Resolved, reader: ReaderName | undefined, name: string, ctx: Ctx): Resolved {
  if (own.state !== 'on' && own.state !== 'off') return own;
  const second = secondOn(reader, name, ctx);
  if (second === undefined) return own;
  if (own.state === 'on') return { ...own, note: own.note === undefined ? second.note : `${own.note} ${second.note}` };
  return { ...own, state: 'on', source: second.source, note: second.note };
}

/**
 * The state of a variable that no layer sets: the answer of its reader when it has one, else `whenUnset`. A `null` answer means
 * `whenUnset`.
 */
function unsetState(name: string, whenUnset: WhenUnset, reader: ReaderName | undefined, ctx: Ctx): Pick<Resolved, 'state' | 'source' | 'note'> {
  const answer = readerAnswer(reader, name, ctx);
  if (answer === undefined || answer === null) return { state: whenUnset.state, source: 'default' };
  if (!answer.on) return { state: 'off', source: answer.source };
  return { state: 'on', source: answer.source, note: isAlsoOnReader(reader) ? ALSO_ON[reader] : answer.note };
}

/**
 * The layers as they are when `item` of the variable `name` is left out: the variable itself is gone, or, for a list, only that item.
 * The reader of a switch reads the rest through this, so its answer is the one it gives once the switch is reset.
 */
function withoutItem(name: string, item: string | undefined, ctx: Ctx): Ctx {
  const lookup = (variable: string): Lookup | undefined => {
    if (variable !== name) return ctx.layers.lookup(variable);
    const found = ctx.layers.lookup(name);
    if (item === undefined || found === undefined || typeof found.value !== 'string') return undefined;
    return { ...found, value: listItemsOf(name, found.value).filter((listed) => listed !== item).join(',') };
  };
  return { ...ctx, layers: { ...ctx.layers, lookup } };
}

/**
 * The second source of a switch: its reader says on once the own variable (or the list item) is left out. Undefined when there is none.
 * The value `off` turns the feature off too, unless the reader is one of ALSO_ON: those say on whatever the own value is.
 */
function secondSourceOf(name: string, item: string | undefined, reader: ReaderName | undefined, ctx: Ctx): SecondSource | undefined {
  const answer = readerAnswer(reader, name, withoutItem(name, item, ctx));
  if (answer === undefined || answer === null || !answer.on) return undefined;
  return isAlsoOnReader(reader) ? { offWorks: false, note: ALSO_ON[reader] } : { offWorks: true };
}

function withSecondSourceOf(resolved: Resolved, name: string, item: string | undefined, reader: ReaderName | undefined, ctx: Ctx): Resolved {
  const second = secondSourceOf(name, item, reader, ctx);
  return second === undefined ? resolved : { ...resolved, secondSource: second };
}

/** A blank value of a memory switch variable is unset, as memory-switch.cjs reads it; the panel then shows the state the switch has without it. */
function isBlankMemorySwitch(name: string, value: unknown): boolean {
  return typeof value === 'string' && value.trim() === '' && SWITCH_VARIABLES.includes(name);
}

/** The state of an env switch: its variable's value, with the second source of its reader. */
function resolveEnv(name: string, sw: OnOff, whenUnset: WhenUnset, reader: ReaderName | undefined, ctx: Ctx): Resolved {
  const revision = revisionOf(ctx.layers.user(name));
  const found = ctx.layers.lookup(name);
  if (found === undefined || isBlankMemorySwitch(name, found.value)) {
    return withSecondSourceOf({ ...unsetState(name, whenUnset, reader, ctx), canToggle: true, revision }, name, undefined, reader, ctx);
  }
  const classified = classify(found.value, sw);
  const userValue = ctx.layers.user(name);
  const note = found.source === 'shell' && userValue !== undefined && userValue !== found.value ? SHELL_NOTE : undefined;
  const own: Resolved = { state: classified.state, mode: classified.mode, source: found.source, note, canToggle: true, revision };
  return withSecondSourceOf(withSecondSource(own, reader, name, ctx), name, undefined, reader, ctx);
}

function resolveList(sw: ListSwitch, whenUnset: WhenUnset, reader: ReaderName | undefined, ctx: Ctx): Resolved {
  const revision = revisionOf(ctx.layers.user(sw.env));
  if (sw.env === 'OMC_ENABLE_TOOLS') {
    const disabled = ctx.layers.lookup('OMC_DISABLE_TOOLS');
    if (disabled !== undefined && listedIn('OMC_DISABLE_TOOLS', sw.item, disabled.value)) {
      // The disabled list wins over the enabled one; the note says so, and the panel may still write the item.
      return { state: 'off', source: disabled.source, note: DISABLED_NOTE, canToggle: true, revision };
    }
  }
  const found = ctx.layers.lookup(sw.env);
  if (found === undefined) {
    if (reader !== undefined) {
      return withSecondSourceOf({ ...unsetState(sw.env, whenUnset, reader, ctx), canToggle: true, revision }, sw.env, sw.item, reader, ctx);
    }
    return { state: (sw.unsetItems ?? []).includes(sw.item) ? 'on' : 'off', source: 'default', canToggle: true, revision };
  }
  if (typeof found.value !== 'string') {
    const note = 'The variable is not a text value; fix it by hand.';
    const howTo =
      found.source === 'project'
        ? 'Fix it by hand in .claude/settings.local.json or .claude/settings.json.'
        : 'Fix it by hand in settings.json.';
    return { state: 'custom', source: found.source, note, canToggle: false, howTo, revision };
  }
  const own: Resolved = { state: listedIn(sw.env, sw.item, found.value) ? 'on' : 'off', source: found.source, canToggle: true, revision };
  return withSecondSourceOf(withSecondSource(own, reader, sw.env, ctx), sw.env, sw.item, reader, ctx);
}

/** The note of a security switch that OMC_SECURITY=strict forces on. */
const STRICT_NOTE = 'OMC_SECURITY=strict forces it on; a config file cannot turn it off.';

/** Whether a switch is a security flag that the project `.claude/omc.jsonc` can only tighten: security-config.ts reads it only when true. */
function isTighteningFlag(sw: ConfigSwitch): boolean {
  return (
    sw.file === 'omc-jsonc' &&
    sw.path.startsWith('security.') &&
    (TIGHTENING_FLAGS as readonly string[]).includes(sw.path.slice('security.'.length))
  );
}

/**
 * The OMC_SECURITY value that forces a security switch on. Under strict, security-config.ts sets every TIGHTENING_FLAGS switch on,
 * and a file can only tighten it: the switch is on whatever its file says. Undefined when strict does not force the switch.
 */
function strictForcing(sw: ConfigSwitch, ctx: Ctx): Lookup | undefined {
  if (!isTighteningFlag(sw)) return undefined;
  const found = ctx.layers.lookup('OMC_SECURITY');
  return found?.value === 'strict' ? found : undefined;
}

/** The note of a config switch whose key the project `.claude/omc.jsonc` sets: the loader merges that file over the user file. */
const PROJECT_CONFIG_NOTE = 'This switch saves only the user config; this project uses the value in .claude/omc.jsonc, so change it there.';
const PROJECT_CONFIG_UNREADABLE = '.claude/omc.jsonc cannot be read, so OMC skips it and the user or default value is shown; fix that file.';
const PROJECT_CONFIG_HELD = '.claude/omc.jsonc sets it; change it there.';

/** The state of a config switch for the value of its key: `custom` for a value that the switch does not name. */
function configStateOf(sw: ConfigSwitch, value: ConfigJson): ViewState {
  return value === sw.on ? 'on' : value === sw.off ? 'off' : 'custom';
}

/**
 * The value of a config key that the project `.claude/omc.jsonc` sets and the loader uses, or undefined. The project file wins over the
 * user file in the loader, so a key it sets is the value omc uses, whatever the user file says. A tightening flag is the exception: its
 * project value counts only when true, so a project false leaves the user file in charge.
 */
function projectValueOf(sw: ConfigSwitch, ctx: Ctx): ConfigJson | undefined {
  if (sw.file !== 'omc-jsonc') return undefined;
  const project = ctx.projectConfig(sw.path);
  if (project.ok !== true || !project.present) return undefined;
  return isTighteningFlag(sw) && project.value !== true ? undefined : project.value;
}

/**
 * Whether the project file decides the state of a config switch: no strict force, a readable user file and no session variable come
 * first in resolveConfig, and the project sets the key.
 */
function projectDecidesConfig(sw: ConfigSwitch, ctx: Ctx): boolean {
  if (strictForcing(sw, ctx) !== undefined || !ctx.config(sw.file, sw.path).ok) return false;
  if (sw.env !== undefined && ctx.layers.lookup(sw.env) !== undefined) return false;
  return projectValueOf(sw, ctx) !== undefined;
}

function resolveConfig(sw: ConfigSwitch, whenUnset: WhenUnset, ctx: Ctx): Resolved {
  const source: Source = sw.file === 'omc-config' ? 'config-file' : 'other-file';
  const read = ctx.config(sw.file, sw.path);
  const revision = revisionOf(read.ok && read.present ? read.value : undefined);
  const forced = strictForcing(sw, ctx);
  if (forced !== undefined) return { state: 'on', source: forced.source, note: STRICT_NOTE, canToggle: true, revision };
  if (!read.ok) return { state: 'custom', source, note: UNREADABLE_CONFIG, canToggle: false, revision };
  if (sw.env !== undefined) {
    const found = ctx.layers.lookup(sw.env);
    if (found !== undefined) return { state: booleanText(found.value), source: found.source, canToggle: true, revision };
  }
  const projectValue = projectValueOf(sw, ctx);
  if (projectValue !== undefined) {
    return { state: configStateOf(sw, projectValue), source: 'project', note: PROJECT_CONFIG_NOTE, canToggle: true, revision };
  }
  const project = sw.file === 'omc-jsonc' ? ctx.projectConfig(sw.path) : undefined;
  const note = project?.ok === false ? PROJECT_CONFIG_UNREADABLE : undefined;
  if (!read.present) return { state: whenUnset.state, source: 'default', note, canToggle: true, revision };
  return { state: configStateOf(sw, read.value), source, note, canToggle: true, revision };
}

const MANUAL_UNREADABLE = 'The variable is set to a value the panel cannot read, so its state is unknown.';
const NOT_RUNNING = 'The variable is set, but the feature is not running.';
const STILL_REGISTERED = 'The variable is not on, but the feature is still registered.';

/**
 * A command switch: the variable says what the user asked for, the adapter says what is registered. The state is on only when
 * both agree, or when the variable is not on and the registration stays; the note tells the user which one holds. A value the
 * registry does not know is custom, whether or not the feature is registered.
 */
function resolveCommand(sw: CommandSwitch, ctx: Ctx): Resolved {
  const variable = sw.env?.env;
  let read: ReturnType<FeatureAdapter['read']>;
  try {
    read = ctx.deps.adapters[sw.adapter].read(sw.item);
  } catch {
    return { state: 'custom', source: 'other-file', note: UNREADABLE_STATE, canToggle: false, revision: revisionOf(undefined) };
  }
  const revision = variable !== undefined ? revisionOf(ctx.layers.user(variable)) : revisionOf(JSON.stringify([read.state, read.mode ?? null]));
  const fromAdapter: Resolved = {
    state: read.state,
    mode: read.mode,
    note: read.note,
    source: sw.adapter === 'browser' ? 'registration' : 'other-file',
    canToggle: true,
    revision,
  };
  const found = variable === undefined ? undefined : ctx.layers.lookup(variable);
  if (sw.env === undefined || variable === undefined || found === undefined || read.state === 'custom') return fromAdapter;
  const classified = classify(found.value, sw.env);
  if (classified.state === 'custom') return { state: 'custom', source: found.source, canToggle: true, revision };
  const registered = read.state === 'on';
  if (classified.state === 'on') {
    if (registered) return { state: 'on', mode: classified.mode ?? read.mode, source: found.source, canToggle: true, revision };
    return { state: 'off', source: found.source, note: read.note === undefined ? NOT_RUNNING : `${NOT_RUNNING} ${read.note}`, canToggle: true, revision };
  }
  if (registered) {
    return { ...fromAdapter, note: read.note === undefined ? STILL_REGISTERED : `${STILL_REGISTERED} ${read.note}` };
  }
  return { state: 'off', source: found.source, canToggle: true, revision };
}

/** What a value of a manual switch says: `on`, `off` (the code reads it as turned off), `custom` (the code does not read it), or `depends` (the unset default applies). */
type ManualVerdict = 'on' | 'off' | 'custom' | 'depends';

/** The largest session bound of ralph-loop.ts, in seconds. */
const RALPH_SESSION_MAX_SECONDS = 2147483;
/** The largest background task limit of scripts/lib/background-limit.mjs. */
const BACKGROUND_LIMIT_MAX = 50;

/**
 * The other variables that also set a manual switch, after its own. When its own variable is absent or blank, the first of these that is set
 * to a non-blank value decides the state: spend-admission.mjs spendPolicy takes a USD ceiling when no token ceiling is set.
 */
const MANUAL_ALSO_ENV: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ['OMC_SPEND_CEILING_TOKENS', ['OMC_SPEND_CEILING_USD']],
]);

/**
 * The manual switches whose value decides the state: each rule copies the test its reader makes of the value. A value the reader uses
 * is `on`, one it reads as turned off is `off`, and one it rejects is `custom`. A variable not in this map is on for any value.
 */
const MANUAL_VALUES: ReadonlyMap<string, (value: string) => ManualVerdict> = new Map<string, (value: string) => ManualVerdict>([
  // ralph-loop.ts parseSessionTimeoutMs: trimmed digits; 0 is no bound; a bound above the largest value is rejected.
  [
    'OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS',
    (value) => {
      const trimmed = value.trim();
      if (trimmed === '') return 'depends';
      if (!/^\d+$/.test(trimmed) || Number(trimmed) > RALPH_SESSION_MAX_SECONDS) return 'custom';
      return Number(trimmed) === 0 ? 'off' : 'on';
    },
  ],
  // advisor.mjs advisorConfig: a finite number above 0 is the cap; a finite number at or below 0 means no cap; anything else is rejected.
  [
    'OMC_ADVISOR_SESSION_MAX_USD',
    (value) => {
      const number = Number(value);
      if (!Number.isFinite(number)) return 'custom';
      return number > 0 ? 'on' : 'off';
    },
  ],
  // background-limit.mjs backgroundTaskLimit: a whole number from 1 to the largest limit; an empty value is unset, so the config files decide
  // (depends); any other value is ignored.
  [
    'OMC_MAX_BACKGROUND_TASKS',
    (value) => {
      if (value === '') return 'depends';
      return /^[1-9]\d*$/.test(value) && Number(value) <= BACKGROUND_LIMIT_MAX ? 'on' : 'custom';
    },
  ],
  // runtime-v2.ts explicitTaskFailureLimit: the trimmed text goes through Number; only an integer from 1 to 100 is stored and refuses a
  // claim, so it is on. Empty, 0 and any other value store no limit, so claim-task is never refused: off.
  [
    'OMC_TEAM_TASK_FAILURE_LIMIT',
    (value) => {
      const limit = Number(value.trim());
      return Number.isInteger(limit) && limit >= 1 && limit <= 100 ? 'on' : 'off';
    },
  ],
  // bash-intercept.mjs bashInterceptRules: a list with at least one rule name turns the intercept on; a name that is not a rule is ignored.
  ['OMC_BASH_INTERCEPT', (value) => (bashInterceptRules({ OMC_BASH_INTERCEPT: value }).rules.size > 0 ? 'on' : 'custom')],
  // media-letta.mjs videoProviderSwitch: trimmed; empty is unset; `letta` is on; any other value is rejected.
  [
    'OMC_VIDEO_PROVIDER',
    (value) => {
      const trimmed = value.trim();
      if (trimmed === '') return 'off';
      return trimmed === 'letta' ? 'on' : 'custom';
    },
  ],
  // alias-resolver.ts isWarningOptedOut: exactly 1 hides the warnings; an empty value does not, so the warnings stay shown (off).
  ['OMC_ALIAS_WARNINGS_DISABLED', (value) => (value === '1' ? 'on' : value === '' ? 'off' : 'custom')],
  // spend-admission.mjs positiveInteger: trimmed digits up to 15 digits; a number above 0 is the ceiling; any other value is rejected.
  [
    'OMC_SPEND_CEILING_TOKENS',
    (value) => {
      const trimmed = value.trim();
      if (trimmed === '') return 'off';
      return /^[0-9]{1,15}$/.test(trimmed) && Number(trimmed) > 0 ? 'on' : 'custom';
    },
  ],
  // spend-admission.mjs positiveNumber: trimmed digits with an optional fraction; a number above 0 is the ceiling; any other value is rejected.
  [
    'OMC_SPEND_CEILING_USD',
    (value) => (/^[0-9]+(\.[0-9]+)?$/.test(value.trim()) && Number(value.trim()) > 0 ? 'on' : 'custom'),
  ],
]);

/**
 * The variable that decides a manual switch: its own when it is set to a non-blank value or to a value that is not text, else the first
 * of MANUAL_ALSO_ENV that is set to a non-blank value, else its own (absent, or blank, which its rule or the unset default reads).
 */
function decidingVariable(env: string, ctx: Ctx): { name: string; found: Lookup } | undefined {
  const own = ctx.layers.lookup(env);
  if (own !== undefined && (typeof own.value !== 'string' || own.value.trim() !== '')) return { name: env, found: own };
  for (const name of MANUAL_ALSO_ENV.get(env) ?? []) {
    const found = ctx.layers.lookup(name);
    if (found !== undefined && typeof found.value === 'string' && found.value.trim() !== '') return { name, found };
  }
  return own === undefined ? undefined : { name: env, found: own };
}

function resolveManual(sw: ManualSwitch, whenUnset: WhenUnset, ctx: Ctx): Resolved {
  const revision = revisionOf(sw.env === undefined ? undefined : ctx.layers.user(sw.env));
  if (sw.env !== undefined) {
    const deciding = decidingVariable(sw.env, ctx);
    if (deciding !== undefined) {
      const { name, found } = deciding;
      if (sw.off !== undefined && found.value === sw.off) {
        return { state: 'off', source: found.source, canToggle: false, howTo: sw.howTo, revision };
      }
      if (typeof found.value !== 'string') {
        return { state: 'depends', source: found.source, note: MANUAL_UNREADABLE, canToggle: false, howTo: sw.howTo, revision };
      }
      // A variable of MANUAL_VALUES is read by its value; any other value that is set turns the switch on.
      const rule = MANUAL_VALUES.get(name);
      if (rule !== undefined) {
        const verdict = rule(found.value);
        if (verdict === 'depends') {
          return {
            state: 'depends',
            source: found.source,
            ...(whenUnset.state === 'depends' ? { note: whenUnset.note } : {}),
            canToggle: false,
            howTo: sw.howTo,
            revision,
          };
        }
        if (verdict === 'custom') return { state: 'custom', source: found.source, canToggle: false, howTo: sw.howTo, revision };
        return { state: verdict, source: found.source, canToggle: false, howTo: sw.howTo, revision };
      }
      // An empty value of a variable without its own rule says nothing the panel can read.
      if (found.value === '') {
        return { state: 'depends', source: found.source, note: MANUAL_UNREADABLE, canToggle: false, howTo: sw.howTo, revision };
      }
      return { state: 'on', source: found.source, canToggle: false, howTo: sw.howTo, revision };
    }
  }
  return { state: whenUnset.state, source: 'default', canToggle: false, howTo: sw.howTo, revision };
}

function resolveSwitch(sw: Switch, whenUnset: WhenUnset, reader: ReaderName | undefined, ctx: Ctx): Resolved {
  switch (sw.kind) {
    case 'env':
      return resolveEnv(sw.env, sw, whenUnset, reader, ctx);
    case 'list':
      return resolveList(sw, whenUnset, reader, ctx);
    case 'config':
      return resolveConfig(sw, whenUnset, ctx);
    case 'command':
      return resolveCommand(sw, ctx);
    case 'manual':
      return resolveManual(sw, whenUnset, ctx);
  }
}

function modesOf(sw: Switch): Mode[] | undefined {
  if (sw.kind === 'env') return sw.modes;
  if (sw.kind === 'command') return sw.env?.modes;
  return undefined;
}

/** The value a plain `on` writes to the variable of a switch: the on value of an env switch, or of the variable of a command switch. */
function onValueOf(sw: Switch): string | undefined {
  if (sw.kind === 'env') return sw.on;
  if (sw.kind === 'command') return sw.env?.on;
  return undefined;
}

function isSetOf(sw: Switch, ctx: Ctx): boolean {
  switch (sw.kind) {
    case 'env':
    case 'list':
      return ctx.layers.lookup(sw.env) !== undefined;
    case 'config': {
      const read = ctx.config(sw.file, sw.path);
      return read.ok && read.present;
    }
    case 'command':
      return sw.env !== undefined && ctx.layers.lookup(sw.env.env) !== undefined;
    case 'manual':
      return sw.env !== undefined && ctx.layers.lookup(sw.env) !== undefined;
  }
}

/** The variable a switch of kind `env`, `list` or `command` writes. Config and manual switches are not session variables. */
function sessionVariableOf(sw: Switch): string | undefined {
  if (sw.kind === 'env' || sw.kind === 'list') return sw.env;
  if (sw.kind === 'command') return sw.env?.env;
  return undefined;
}

/** The place a layer names in a ready sentence: the shell, the project file, or settings.json. */
function placeOf(found: Lookup): string {
  if (found.source === 'shell') return 'the shell';
  if (found.source === 'project') return found.file ?? '.claude/settings.json';
  return 'settings.json';
}

/** Whether the user's settings.json switches the switch off: its `off` or `offAlso` value (env), or its file value (config). */
function offByUserOf(sw: Switch, ctx: Ctx): boolean {
  if (sw.kind === 'env') {
    const stored = ctx.layers.user(sw.env);
    return stored !== undefined && classify(stored, sw).state === 'off';
  }
  if (sw.kind === 'config') {
    const read = ctx.config(sw.file, sw.path);
    return read.ok && read.present && read.value === sw.off;
  }
  return false;
}

/** The ready sentence that another place decides the state of the switch, or undefined when none does. Read in the order of FeatureView.held. */
function heldOf(sw: Switch, ctx: Ctx): string | undefined {
  if (sw.kind === 'config') {
    const forced = strictForcing(sw, ctx);
    if (forced !== undefined) return `OMC_SECURITY=strict in ${placeOf(forced)} forces this on; change OMC_SECURITY there.`;
    // The project file sets the key and the loader uses it, so a user-file write would not change the state: a bundle leaves it by hand.
    if (projectDecidesConfig(sw, ctx)) return PROJECT_CONFIG_HELD;
  }
  if (sw.kind === 'list') {
    const disabled = ctx.layers.lookup('OMC_DISABLE_TOOLS');
    if (disabled !== undefined && listedIn('OMC_DISABLE_TOOLS', sw.item, disabled.value)) {
      return `Remove ${sw.item} from OMC_DISABLE_TOOLS in ${placeOf(disabled)}.`;
    }
  }
  const name = variableOf(sw);
  const found = name === undefined ? undefined : ctx.layers.lookup(name);
  if (name === undefined || found === undefined) return undefined;
  if (found.source === 'project') return `${placeOf(found)} sets it; change it there.`;
  if (found.source === 'shell' && ctx.layers.user(name) !== found.value) return 'The shell sets it; change it there.';
  return undefined;
}

/** The view of a switch. `ctx` is the context of its feature: a project file that the omc commands do not read does not hold a `cli` switch. */
function switchViewOf(resolved: Resolved, sw: Switch, whenUnset: WhenUnset, effects: Effect[], ctx: Ctx): SwitchView {
  const held = heldOf(sw, ctx);
  const onValue = onValueOf(sw);
  const view: SwitchView = {
    ...resolved,
    modes: modesOf(sw),
    whenUnset,
    effects,
    canReset: sw.kind !== 'command',
    ...(onValue === undefined ? {} : { onValue }),
    offByUser: offByUserOf(sw, ctx),
    ...(held === undefined ? {} : { held }),
    ...(sw.kind === 'config' && strictForcing(sw, ctx) !== undefined ? { forcedByStrict: true as const } : {}),
  };
  if (resolved.state === 'custom' || !storedCustom(sw, view, ctx.layers)) return view;
  // A list in settings.json that is not text is never replaced from here: howTo says so, and the screen names it instead of asking.
  if (sw.kind === 'list') return { ...view, storedCustom: true, howTo: 'Fix it by hand in settings.json.' };
  return { ...view, storedCustom: true };
}

/** A setting of a feature: a value the user types, or an option. `ctx` is the session context; the feature's own context is derived from it. */
function settingViewOf(setting: SettingEntry, feature: FeatureEntry, ctx: Ctx): SettingView {
  const featureCtx = contextFor(feature.surface, ctx);
  if (setting.kind === 'value') {
    // A value that a session need reads is looked up in the session layers, the same as the needs of `needsOf`.
    const valueCtx = readsSessionLayers(feature, setting.name) ? ctx : featureCtx;
    return { name: setting.name, kind: 'value', isSet: valueCtx.layers.lookup(setting.name) !== undefined };
  }
  const control = switchViewOf(
    withProjectNote(
      feature.surface,
      setting.switch,
      withProjectProblemNote(featureCtx.layers, resolveSwitch(setting.switch, setting.whenUnset, undefined, featureCtx)),
    ),
    setting.switch,
    setting.whenUnset,
    setting.effects,
    featureCtx,
  );
  return {
    name: setting.name,
    kind: 'option',
    isSet: isSetOf(setting.switch, featureCtx),
    title: setting.title,
    summary: setting.summary,
    control,
  };
}

function appliesAfterOf(feature: FeatureEntry): FeatureView['appliesAfter'] {
  if (feature.appliesNow === true) return 'now';
  return feature.surface === 'cli' ? 'next-command' : 'restart';
}

interface Built {
  model: PanelModel;
  ctx: Ctx;
}

/** The switch of a planned change: a feature's, or a setting's (`option:<name>`). */
function switchOfPlanned(id: SwitchId, registry: Registry): Switch | undefined {
  if (id.startsWith('option:')) {
    const name = id.slice('option:'.length);
    const setting = registry.settings.find((candidate) => candidate.kind === 'option' && candidate.name === name);
    return setting?.kind === 'option' ? setting.switch : undefined;
  }
  return registry.features.find((feature) => feature.id === id)?.switch;
}

/**
 * The values that planned changes give the variables and the features, so the needs that read them see the saved state. An env switch
 * takes its on value (its mode when the change names one), its off value, or no value after a reset; a list takes the item in or out.
 * A config or manual switch gives no value here, so the needs that read it keep what they read now.
 */
function plannedOverlay(
  changes: readonly PlannedChange[],
  registry: Registry,
  base: NeedContext,
): { env: Map<string, string | undefined>; features: Map<string, boolean> } {
  const env = new Map<string, string | undefined>();
  const features = new Map<string, boolean>();
  for (const change of changes) {
    const sw = switchOfPlanned(change.id, registry);
    if (sw === undefined) continue;
    if (!change.id.startsWith('option:') && change.to !== 'reset') features.set(change.id, change.to === 'on');
    const written = sw.kind === 'env' ? { name: sw.env, on: sw } : sw.kind === 'command' && sw.env !== undefined ? { name: sw.env.env, on: sw.env } : undefined;
    if (written !== undefined) {
      const value = change.to === 'on' ? (change.mode ?? written.on.on) : change.to === 'off' ? written.on.off : undefined;
      env.set(written.name, value);
    } else if (sw.kind === 'list') {
      const current = env.has(sw.env) ? (env.get(sw.env) ?? '') : (base.envValue(sw.env) ?? '');
      const kept = listItemsOf(sw.env, current).filter((item) => item !== sw.item);
      const on = change.to === 'on' || (change.to === 'reset' && (sw.unsetItems ?? []).includes(sw.item));
      env.set(sw.env, (on ? [...kept, sw.item] : kept).join(','));
    }
  }
  return { env, features };
}

/** Reads every switch of the registry. It starts no program: a program is only looked for on PATH. */
function buildPanel(deps: PanelDeps): Built {
  const ctx = contextOf(deps);
  const pairs = deps.registry.features.map((feature) => {
    const featureCtx = contextFor(feature.surface, ctx);
    return {
      feature,
      ctx: featureCtx,
      resolved: withUnloadedNote(
        feature,
        featureCtx,
        withProjectNote(
          feature.surface,
          feature.switch,
          withProjectProblemNote(featureCtx.layers, resolveSwitch(feature.switch, feature.whenUnset, feature.reader, featureCtx)),
        ),
      ),
    };
  });
  const needsOf = (feature: FeatureEntry, featureCtx: Ctx): NeedContext => ({
    cwd: deps.cwd,
    envValue(name) {
      // A need that the session reads sees the project files too; any other need sees what the command sees.
      const found = (readsSessionLayers(feature, name) ? ctx : featureCtx).layers.lookup(name);
      if (found === undefined || typeof found.value !== 'string') return undefined;
      // A command-line feature reads the shell, and settings.json only for the switches that omc loads or the needs read by the session.
      if (found.source === 'settings' && !settingsValueSeen(feature, deps.registry, name, found.value)) return undefined;
      return found.value;
    },
    processEnv: deps.env,
    featureOn: (id) => pairs.some((pair) => pair.feature.id === id && pair.resolved.state === 'on'),
    config: featureCtx.config,
  });
  const features: FeatureView[] = pairs.map(({ feature, ctx: featureCtx, resolved }) => {
    const settings = deps.registry.settings.filter((setting) => setting.feature === feature.id);
    const variable = variableOf(feature.switch);
    const gaps = missingGaps(feature.needs, needsOf(feature, featureCtx), deps.registry);
    return {
      ...switchViewOf(resolved, feature.switch, feature.whenUnset, feature.effects, featureCtx),
      id: feature.id,
      title: feature.title,
      summary: feature.summary,
      group: feature.group,
      missing: gaps.map((gap) => gap.text),
      gaps,
      offeredByHand: feature.switch.kind === 'manual' && feature.switch.env === undefined,
      requires: requiredChoices(feature.needs, needsOf(feature, featureCtx), deps.registry),
      appliesAfter: appliesAfterOf(feature),
      settings: settings.map((setting) => settingViewOf(setting, feature, ctx)),
      searchNames: [feature.id, ...(variable === undefined ? [] : [variable]), ...settings.map((setting) => setting.name)],
      docs: feature.docs,
    };
  });
  const model: PanelModel = {
    groups: GROUPS.map((group) => ({ id: group.id, title: group.title })),
    features,
    ...(ctx.layers.problem === undefined ? {} : { problem: ctx.layers.problem }),
    ...(ctx.layers.projectProblemFile === undefined ? {} : { projectProblemFile: ctx.layers.projectProblemFile }),
    gapsAfter: (feature: string, changes: readonly PlannedChange[]): Gap[] => {
      const pair = pairs.find((candidate) => candidate.feature.id === feature);
      if (pair === undefined) return [];
      const base = needsOf(pair.feature, pair.ctx);
      const planned = plannedOverlay(changes, deps.registry, base);
      const next: NeedContext = {
        ...base,
        envValue: (name) => (planned.env.has(name) ? planned.env.get(name) : base.envValue(name)),
        featureOn: (id) => (planned.features.has(id) ? planned.features.get(id) === true : base.featureOn(id)),
      };
      return missingGaps(pair.feature.needs, next, deps.registry);
    },
  };
  return { model, ctx };
}

/** The state of every switch of the registry, from the shell, the project files and the user settings. Starts no program. */
export function loadPanel(): PanelModel {
  return loadPanelWith(defaultDeps());
}

/** `loadPanel` with explicit dependencies: the tests point it at their own project, home and adapters. */
export function loadPanelWith(deps: PanelDeps): PanelModel {
  return buildPanel(deps).model;
}

/** The variables whose shell value a Claude Code session may hold from an earlier value: see `withoutOldSessionValues`. */
function sessionNamesOf(registry: Registry): Set<string> {
  const names = new Set<string>(['OMC_DISABLE_TOOLS']);
  const add = (sw: Switch): void => {
    const name = sessionVariableOf(sw);
    if (name !== undefined) names.add(name);
  };
  for (const feature of registry.features) add(feature.switch);
  for (const setting of registry.settings) {
    if (setting.kind === 'option') add(setting.switch);
  }
  return names;
}

const SESSION_PROBE = 'OMC_PANEL_PROBE';

/**
 * In a Claude Code session, drops the shell values of switches that differ from settings.json, also when settings.json lacks them. The
 * session keeps the environment it started with, so a shell value there is an earlier value, not the one the file holds. Outside a
 * Claude Code session, or when settings.json cannot be read, nothing changes. `old` maps the variables that were dropped to their shell values.
 * A shell value that a project file holds too is not an earlier value: it is dropped, but not put in `old`.
 */
export function withoutOldSessionValues(deps: PanelDeps): { deps: PanelDeps; old: ReadonlyMap<string, string> } {
  const unchanged = { deps, old: new Map<string, string>() };
  if (deps.env.CLAUDECODE !== '1') return unchanged;
  try {
    readUserSettingsEnv(SESSION_PROBE);
  } catch {
    return unchanged;
  }
  const env: NodeJS.ProcessEnv = { ...deps.env };
  const session = layersOf(deps).session;
  const old = new Map<string, string>();
  for (const name of sessionNamesOf(deps.registry)) {
    const value = deps.env[name];
    if (value === undefined || readUserSettingsEnv(name) === value) continue;
    delete env[name];
    if (session.all(name).find((found) => found.source === 'project')?.value !== value) old.set(name, value);
  }
  return { deps: { ...deps, env }, old };
}

const SESSION_OLD_NOTE = 'This session still holds an earlier value; start a new session. If your shell sets it, change it there.';

/**
 * The view with `oldInSession` and its note, when its variable was dropped by `withoutOldSessionValues`. A tool group is also decided by
 * OMC_DISABLE_TOOLS, so it is marked when the dropped value or the value in settings.json names it (`namedByDisable`).
 */
function markOld<T extends SwitchView>(
  view: T,
  sw: Switch | undefined,
  old: ReadonlyMap<string, string>,
  namedByDisable: (item: string) => boolean,
): T {
  const name = sw === undefined ? undefined : sessionVariableOf(sw);
  const disabledOld = sw?.kind === 'list' && sw.env === 'OMC_ENABLE_TOOLS' && old.has('OMC_DISABLE_TOOLS') && namedByDisable(sw.item);
  if (!disabledOld && (name === undefined || !old.has(name))) return view;
  const note = view.note === undefined ? SESSION_OLD_NOTE : `${view.note} ${SESSION_OLD_NOTE}`;
  return { ...view, oldInSession: true, note };
}

/**
 * The panel model that the bundles and the screen read: `loadPanelWith` on the deps of `withoutOldSessionValues`, with each switch whose
 * shell value was dropped marked `oldInSession`.
 */
export function loadBundlePanelWith(deps: PanelDeps): PanelModel {
  const { deps: current, old } = withoutOldSessionValues(deps);
  const model = loadPanelWith(current);
  if (old.size === 0) return model;
  // The groups named by the dropped OMC_DISABLE_TOOLS value or by the one in settings.json, the value that now holds.
  const droppedDisable = old.get('OMC_DISABLE_TOOLS');
  const settingsDisable = readUserSettingsEnv('OMC_DISABLE_TOOLS');
  const namedByDisable = (item: string): boolean =>
    listedIn('OMC_DISABLE_TOOLS', item, droppedDisable) || listedIn('OMC_DISABLE_TOOLS', item, settingsDisable);
  const featureSwitch = new Map(deps.registry.features.map((feature) => [feature.id, feature.switch] as const));
  const optionSwitch = new Map(
    deps.registry.settings.flatMap((setting) => (setting.kind === 'option' ? [[setting.name, setting.switch] as const] : [])),
  );
  return {
    ...model,
    features: model.features.map((feature) => ({
      ...markOld(feature, featureSwitch.get(feature.id), old, namedByDisable),
      settings: feature.settings.map((setting) =>
        setting.control === undefined
          ? setting
          : { ...setting, control: markOld(setting.control, optionSwitch.get(setting.name), old, namedByDisable) },
      ),
    })),
  };
}

/** Where a change goes: a feature or a setting of the registry, with the view it is made on. */
type Resolution =
  | { ok: true; label: string; featureId?: string; sw: Switch; view: SwitchView }
  | { ok: false; label: string; message: string };

function resolveTarget(target: Change['target'], model: PanelModel, registry: Registry): Resolution {
  if ('feature' in target) {
    const id = target.feature;
    const entry = registry.features.find((candidate) => candidate.id === id);
    const view = model.features.find((candidate) => candidate.id === id);
    if (entry === undefined || view === undefined) {
      return { ok: false, label: id, message: `unknown feature: ${id}; list them with: omc features list` };
    }
    return { ok: true, label: entry.id, featureId: entry.id, sw: entry.switch, view };
  }
  const name = target.option;
  const setting = registry.settings.find((candidate) => candidate.kind === 'option' && candidate.name === name);
  const control = model.features
    .flatMap((feature) => feature.settings)
    .find((candidate) => candidate.name === name)?.control;
  if (setting === undefined || setting.kind !== 'option' || control === undefined) {
    return { ok: false, label: name, message: `unknown setting: ${name}` };
  }
  return { ok: true, label: name, sw: setting.switch, view: control };
}

/**
 * Whether the value that a change replaces is custom. For an env or list switch that is the value in settings.json, the file the panel
 * writes: a shell or project value is named in the note of the switch, and does not decide the refusal. Other switches keep the state
 * of their view.
 */
function storedCustom(sw: Switch, view: SwitchView, layers: Layers): boolean {
  if (sw.kind === 'env') {
    const stored = layers.user(sw.env);
    return stored !== undefined && classify(stored, sw).state === 'custom';
  }
  if (sw.kind === 'list') {
    const stored = layers.user(sw.env);
    return stored !== undefined && typeof stored !== 'string';
  }
  if (sw.kind === 'command' && sw.env) {
    const stored = layers.user(sw.env.env);
    return view.state === 'custom' || (stored !== undefined && classify(stored, sw.env).state === 'custom');
  }
  return view.state === 'custom';
}

/** The reason a change is not made on the current state, or undefined when it may run. */
function blockOf(change: Change, label: string, sw: Switch, view: SwitchView, custom: boolean): string | undefined {
  if (change.expected !== view.revision) return `${label} was changed after it was read; it was not changed.`;
  if (!view.canToggle) {
    return view.howTo === undefined ? `${label} cannot be switched from here.` : `${label} is switched by hand: ${view.howTo}`;
  }
  if (change.to === 'reset' && sw.kind === 'command') return `${label} has no reset; switch it on or off.`;
  // A list in settings.json that is not text is refused for every change: the write refuses it too, and --force does not replace it.
  if (custom && sw.kind === 'list') return `${label} is switched by hand: Fix it by hand in settings.json.`;
  if (custom && change.force !== true) {
    return `${label} is set to another value; it was not changed. Run again with --force to replace it.`;
  }
  if (change.to === 'on' && change.mode !== undefined && !(modesOf(sw) ?? []).some((mode) => mode.value === change.mode)) {
    return `${label}: the mode is not one of the modes of this switch; it was not changed.`;
  }
  return undefined;
}

/** The value a variable gets for a change: a mode when one is named, `reset` removes it. */
function valueFor(sw: OnOff, change: Change): string | 'reset' {
  if (change.to === 'reset') return 'reset';
  if (change.to === 'off') return sw.off;
  return change.mode ?? sw.on;
}

interface EnvWrite {
  index: number;
  /** A command runs after its variable is written; this result is final only when the write fails or is refused. */
  command: boolean;
  change: EnvChange;
}

interface ConfigWrite {
  index: number;
  sw: ConfigSwitch;
  expected: string;
  /** The switch shows off before the change. A missing voice calls file then needs no write to show off. */
  shownOff: boolean;
}

interface CommandRun {
  index: number;
  sw: CommandSwitch;
  featureId?: string;
}

/** Lets the event loop pass one poll phase, so that a key or a signal that came during the last command is seen before the next one. */
const turnOfLoop = (): Promise<void> => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

/** The place that keeps a feature in its state against a change, and the panel command that removes it when there is one. */
export interface Keeper {
  /** A variable with its value, `item in VARIABLE` for a list item, or `VARIABLE without item`. */
  name: string;
  /** The layer that sets it. */
  source: Source;
  /** The panel command that removes it. Only for a layer that the panel writes: settings.json. */
  command?: string;
}

function isListVariable(registry: Registry, variable: string): boolean {
  return registry.features.some((feature) => feature.switch.kind === 'list' && feature.switch.env === variable);
}

/** The panel command that switches off the feature that owns a variable, or a list item of it. Undefined when no feature owns it. */
function commandFor(registry: Registry, variable: string, item?: string): string | undefined {
  const owner = registry.features.find((feature) => {
    const sw = feature.switch;
    if (sw.kind === 'env') return item === undefined && sw.env === variable;
    if (sw.kind === 'list') return sw.env === variable && sw.item === item;
    return false;
  });
  return owner === undefined ? undefined : `omc features disable ${owner.id}`;
}

/**
 * A keeper from a layer. A project file is named in the keeper, so that two project files that hold the value show as two rows. The command
 * is added only when the layer is settings.json, the one the panel writes.
 */
function keeperOf(registry: Registry, name: string, layer: Lookup, variable: string, item?: string): Keeper {
  const named = layer.source === 'project' ? `${name} (${layer.file ?? '.claude/settings.json'})` : name;
  const command = layer.source === 'settings' ? commandFor(registry, variable, item) : undefined;
  return command === undefined ? { name: named, source: layer.source } : { name: named, source: layer.source, command };
}

/**
 * The keepers of an env switch: its variable in every layer that holds the state the switch has, when that state is not the one the
 * change asks for.
 */
function envKeepers(registry: Registry, variable: string, onOff: OnOff, wanted: 'on' | 'off', layers: Layers): Keeper[] {
  const found = layers.lookup(variable);
  if (found === undefined) return [];
  const state = classify(found.value, onOff).state;
  if (state === wanted) return [];
  return layers.all(variable).flatMap((layer) => {
    const layerState = classify(layer.value, onOff).state;
    if (layerState !== state) return [];
    // A known value is named, so the user sees which one holds the state; a value the registry does not know is not printed.
    const shown = layerState === 'custom' ? variable : `${variable}=${String(layer.value)}`;
    return [keeperOf(registry, shown, layer, variable)];
  });
}

/**
 * The keepers of a list switch: its item in every layer that lists it when the change asks it off, else the list without it in every
 * layer that sets the variable. The second, when the second source turns the feature on, keeps nothing off.
 */
function listKeepers(registry: Registry, sw: ListSwitch, wanted: 'on' | 'off', layers: Layers, alreadyOn: boolean): Keeper[] {
  const keepers: Keeper[] = [];
  const found = layers.lookup(sw.env);
  if (found !== undefined) {
    const listed = listedIn(sw.env, sw.item, found.value);
    const keeps = wanted === 'off' ? listed : !listed && !alreadyOn;
    for (const layer of keeps ? layers.all(sw.env) : []) {
      if (listedIn(sw.env, sw.item, layer.value) !== listed) continue;
      const name = listed ? `${sw.item} in ${sw.env}` : `${sw.env} without ${sw.item}`;
      keepers.push(keeperOf(registry, name, layer, sw.env, listed ? sw.item : undefined));
    }
  }
  // The disabled list wins over the enabled one: each layer that lists the item in OMC_DISABLE_TOOLS keeps it off.
  if (wanted === 'on' && sw.env === 'OMC_ENABLE_TOOLS') {
    for (const layer of layers.all('OMC_DISABLE_TOOLS')) {
      if (!listedIn('OMC_DISABLE_TOOLS', sw.item, layer.value)) continue;
      keepers.push(keeperOf(registry, `${sw.item} in OMC_DISABLE_TOOLS`, layer, 'OMC_DISABLE_TOOLS'));
    }
  }
  return keepers;
}

/** The keepers of the switch itself: its own variable or list item, in the layers that set it. */
function ownKeepers(registry: Registry, sw: Switch, wanted: 'on' | 'off', layers: Layers, alreadyOn: boolean): Keeper[] {
  switch (sw.kind) {
    case 'env':
      return envKeepers(registry, sw.env, sw, wanted, layers);
    case 'command':
      return sw.env === undefined ? [] : envKeepers(registry, sw.env.env, sw.env, wanted, layers);
    case 'list':
      return listKeepers(registry, sw, wanted, layers, alreadyOn);
    default:
      return [];
  }
}

/**
 * The keepers that a second source gives: each variable, or list item, whose value on its own makes the reader of the feature say
 * on. The reader itself decides, with only that value visible, so the answer is the one the state uses.
 */
function secondKeepers(registry: Registry, reader: AlsoOnReader, own: string | undefined, ctx: Ctx): Keeper[] {
  const read = READERS[reader];
  if (read === undefined) return [];
  const keepers: Keeper[] = [];
  for (const variable of ctx.variables) {
    if (variable === own) continue;
    const found = ctx.layers.lookup(variable);
    if (found === undefined || typeof found.value !== 'string') continue;
    const list = isListVariable(registry, variable);
    // Only a list is split into items; any other value is read whole, as the code reads it.
    const effective = list ? listItemsOf(variable, found.value) : [found.value];
    // Every layer that holds an effective item counts, as in listKeepers and envKeepers. A layer whose item is overridden keeps nothing.
    for (const layer of ctx.layers.all(variable)) {
      if (typeof layer.value !== 'string') continue;
      for (const item of list ? listItemsOf(variable, layer.value) : [layer.value]) {
        if (!effective.includes(item)) continue;
        const alone = read({
          env: {},
          lookup: (name) => (name === variable ? { value: item, source: layer.source } : undefined),
          cwd: ctx.deps.cwd,
          home: ctx.deps.home,
        });
        if (alone?.on !== true) continue;
        keepers.push(keeperOf(registry, list ? `${item} in ${variable}` : `${variable}=${item}`, layer, variable, list ? item : undefined));
      }
    }
  }
  return keepers;
}

/**
 * The places that keep a switch in the state the change does not ask for. `wanted` is the state of the change: `on` for an enable,
 * `off` for a disable or a reset. Read from the same layers as the state, so it names what the state is made of.
 */
export function keepersOf(deps: PanelDeps, target: Change['target'], wanted: 'on' | 'off'): Keeper[] {
  const subject = subjectOf(target, deps.registry);
  if (subject === undefined) return [];
  const ctx = contextFor(subject.surface, contextOf(deps));
  const ownVariable = variableOf(subject.sw);
  const alreadyOn = ownVariable !== undefined && secondOn(subject.reader, ownVariable, ctx) !== undefined;
  const own = ownKeepers(deps.registry, subject.sw, wanted, ctx.layers, alreadyOn);
  const second = wanted === 'off' && isAlsoOnReader(subject.reader) ? secondKeepers(deps.registry, subject.reader, ownVariable, ctx) : [];
  const keepers = [...own, ...second];
  // A value that two sources give under one name is one row; a project file is named in its row, so two project files are two rows.
  return keepers.filter(
    (keeper, index) => keepers.findIndex((other) => other.name === keeper.name && other.source === keeper.source) === index,
  );
}

/**
 * The state a switch has when no layer sets its variable: the code default. Undefined when that default depends on something the
 * panel cannot read, and for a command, whose default is the state of its adapter.
 */
export function defaultStateOf(deps: PanelDeps, target: Change['target']): 'on' | 'off' | undefined {
  const subject = subjectOf(target, deps.registry);
  if (subject === undefined) return undefined;
  const { sw, reader } = subject;
  const read = reader === undefined ? undefined : READERS[reader];
  if (read !== undefined) {
    const answer = read({ env: {}, lookup: () => undefined, cwd: deps.cwd, home: deps.home });
    if (answer === null) return undefined;
    return answer.on ? 'on' : 'off';
  }
  if (sw.kind === 'list') return (sw.unsetItems ?? []).includes(sw.item) ? 'on' : 'off';
  if (sw.kind === 'command') return undefined;
  return subject.whenUnset.state === 'depends' ? undefined : subject.whenUnset.state;
}

/** The switch of a change, the reader that gives its second source, and the surface it is read on. */
function subjectOf(
  target: Change['target'],
  registry: Registry,
): { sw: Switch; reader: ReaderName | undefined; surface: FeatureEntry['surface']; whenUnset: WhenUnset } | undefined {
  if ('feature' in target) {
    const entry = registry.features.find((candidate) => candidate.id === target.feature);
    if (entry === undefined) return undefined;
    return { sw: entry.switch, reader: entry.reader, surface: entry.surface, whenUnset: entry.whenUnset };
  }
  const setting = registry.settings.find((candidate) => candidate.kind === 'option' && candidate.name === target.option);
  if (setting === undefined || setting.kind !== 'option') return undefined;
  const owner = registry.features.find((feature) => feature.id === setting.feature);
  return { sw: setting.switch, reader: undefined, surface: owner?.surface ?? 'session', whenUnset: setting.whenUnset };
}

async function applyWith(
  deps: PanelDeps,
  changes: readonly Change[],
  onResult: ((result: ChangeResult) => void) | undefined,
  shouldStop: (() => boolean) | undefined,
): Promise<ChangeResult[]> {
  const { model, ctx } = buildPanel(deps);
  const results: Array<ChangeResult | undefined> = changes.map(() => undefined);
  const finish = (index: number, status: ChangeResult['status'], message: string): void => {
    const result: ChangeResult = { target: changes[index].target, status, message };
    results[index] = result;
    onResult?.(result);
  };

  const envWrites: EnvWrite[] = [];
  const configWrites: ConfigWrite[] = [];
  const commandRuns: CommandRun[] = [];
  // The variable of a command that was written before the command ran: a failed or skipped command says so.
  const written = new Map<number, string>();

  changes.forEach((change, index) => {
    const resolution = resolveTarget(change.target, model, deps.registry);
    if (!resolution.ok) {
      finish(index, 'refused', resolution.message);
      return;
    }
    const { label, sw, view } = resolution;
    const block = blockOf(change, label, sw, view, storedCustom(sw, view, ctx.layers));
    if (block !== undefined) {
      finish(index, 'refused', block);
      return;
    }
    switch (sw.kind) {
      case 'env':
        envWrites.push({
          index,
          command: false,
          change: { kind: 'value', name: sw.env, to: valueFor(sw, change), expected: view.revision },
        });
        break;
      case 'list':
        envWrites.push({
          index,
          command: false,
          change: { kind: 'item', name: sw.env, item: sw.item, to: change.to, unsetItems: sw.unsetItems, expected: view.revision },
        });
        break;
      case 'config':
        configWrites.push({ index, sw, expected: change.expected, shownOff: view.state === 'off' });
        break;
      case 'command':
        if (sw.env !== undefined) {
          envWrites.push({
            index,
            command: true,
            change: { kind: 'value', name: sw.env.env, to: valueFor(sw.env, change), expected: view.revision },
          });
        }
        commandRuns.push({ index, sw, featureId: resolution.featureId });
        break;
      case 'manual':
        finish(index, 'refused', `${label} is switched by hand.`);
        break;
    }
  });

  // settings.json first. A write that fails or is refused ends its change; a command waits for its variable.
  let envFailed = false;
  if (envWrites.length > 0) {
    let outcomes: EnvChangeResult[];
    try {
      outcomes = writeUserSettingsChanges(envWrites.map((write) => write.change));
    } catch (error) {
      outcomes = envWrites.map((write): EnvChangeResult => ({ name: write.change.name, status: 'failed', message: errorMessage(error) }));
    }
    envWrites.forEach((write, position) => {
      const outcome = outcomes[position];
      if (outcome.status === 'failed') envFailed = true;
      if (outcome.status === 'failed' || outcome.status === 'refused') {
        finish(write.index, outcome.status, outcome.message);
      } else if (!write.command) {
        finish(write.index, outcome.status, outcome.message);
      } else if (outcome.status === 'changed') {
        written.set(write.index, write.change.name);
      }
    });
  }

  // The config files, each under its own lock. The value read here is the one compared, then written.
  let configFailed = false;
  for (const write of configWrites) {
    const change = changes[write.index];
    const label = write.sw.path;
    const current = readConfigKey(write.sw.file, write.sw.path);
    if (!current.ok) {
      configFailed = true;
      finish(write.index, 'failed', `${label}: ${current.problem}`);
      continue;
    }
    if (revisionOf(current.present ? current.value : undefined) !== write.expected) {
      finish(write.index, 'refused', `${label} was changed after it was read; it was not changed.`);
      continue;
    }
    // The voice calls file is created only by a turn on: without it, a switch that shows off already reads off.
    if (change.to === 'off' && write.sw.file === 'voice-calls' && write.shownOff && !configFileExists(write.sw.file)) {
      finish(write.index, 'unchanged', `${label}: already off; the voice calls file was not created.`);
      continue;
    }
    const expected: ConfigValue = current.present ? { present: true, value: current.value } : { present: false };
    const written =
      change.to === 'reset'
        ? removeConfigKey(write.sw.file, write.sw.path, expected)
        : setConfigKey(write.sw.file, write.sw.path, change.to === 'on' ? write.sw.on : write.sw.off, expected);
    if (written.status === 'failed') configFailed = true;
    finish(write.index, written.status, written.message);
  }

  // The commands, one after another. A failed one does not stop the next.
  const dependsOnFailed = (featureId: string | undefined): boolean => {
    const entry = deps.registry.features.find((candidate) => candidate.id === featureId);
    return (entry?.needs ?? []).some((need) =>
      featureChoices(need).some((ids) =>
        ids.every((id) => {
          const index = changes.findIndex((change) => 'feature' in change.target && change.target.feature === id);
          const result = index < 0 ? undefined : results[index];
          return result !== undefined && (result.status === 'failed' || result.status === 'refused' || result.status === 'skipped');
        }),
      ),
    );
  };
  const writtenNote = (index: number): string => {
    const name = written.get(index);
    return name === undefined ? '' : ` ${name} was already written to settings.json.`;
  };
  for (const run of commandRuns) {
    if (results[run.index] !== undefined) continue;
    await turnOfLoop();
    if (shouldStop?.()) {
      finish(run.index, 'skipped', `The save was stopped before this change was made.${writtenNote(run.index)}`);
      continue;
    }
    if (envFailed || configFailed) {
      finish(run.index, 'skipped', `A settings file could not be written; the command did not run.${writtenNote(run.index)}`);
      continue;
    }
    if (dependsOnFailed(run.featureId)) {
      finish(run.index, 'skipped', `A feature it needs did not change; the command did not run.${writtenNote(run.index)}`);
      continue;
    }
    const change = changes[run.index];
    let outcome: { ok: boolean; message: string };
    try {
      outcome = await deps.adapters[run.sw.adapter].apply(change.to === 'off' ? 'off' : 'on', {
        mode: change.mode,
        item: run.sw.item,
        env: deps.env,
      });
    } catch (error) {
      outcome = { ok: false, message: errorMessage(error) };
    }
    finish(run.index, outcome.ok ? 'changed' : 'failed', outcome.ok ? outcome.message : `${outcome.message}${writtenNote(run.index)}`);
  }

  return results.map((result, index) => {
    if (result === undefined) throw new Error(`internal: change ${index} has no result`);
    return result;
  });
}

/**
 * Applies a batch of changes and returns one result per change, in order. `onResult` is called as each result is known. A change
 * is made only when the revision it was made on still matches (`expected`) and its state allows it: a custom value in settings.json
 * needs `force`. Nothing runs after a failed write to settings.json or a config file. `shouldStop` is asked before each command: once it
 * says yes, the commands that did not start are skipped, and each skipped command names the variable that is already saved.
 */
export function applyChanges(
  changes: readonly Change[],
  onResult?: (result: ChangeResult) => void,
  shouldStop?: () => boolean,
): Promise<ChangeResult[]> {
  return applyWith(defaultDeps(), changes, onResult, shouldStop);
}

/** `applyChanges` with explicit dependencies: the tests point it at their own project, home and adapters. */
export function applyChangesWith(
  deps: PanelDeps,
  changes: readonly Change[],
  onResult?: (result: ChangeResult) => void,
  shouldStop?: () => boolean,
): Promise<ChangeResult[]> {
  return applyWith(deps, changes, onResult, shouldStop);
}

