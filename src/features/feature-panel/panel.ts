/**
 * The state and the changes of the feature panel. `loadPanel` reads every switch of the registry and says where its value comes
 * from. `applyChanges` writes a batch in the order the plan sets: settings.json first, then the config files, then the commands,
 * and every change gets its own result. `listFeatures`, `setFeature` and `featureStatuses` are the `omc features` commands on
 * top of both.
 *
 * Values from files never reach a message or a result: an unknown value shows as `other` or `custom`, nothing more.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ADAPTERS } from './adapters/index.js';
import { readConfigKey, removeConfigKey, setConfigKey, type ConfigRead, type ConfigValue } from './config-store.js';
import { GROUPS } from './groups.js';
import { missingNeeds, type NeedContext } from './needs.js';
import { REGISTRY, variableOf } from './registry.js';
import { READERS } from './readers.js';
import { readUserSettingsEnv, revisionOf, writeUserSettingsChanges, type EnvChange, type EnvChangeResult } from '../whats-new/index.js';
import type {
  AdapterName,
  Change,
  ChangeResult,
  ConfigFile,
  FeatureAdapter,
  FeatureEntry,
  FeatureView,
  Mode,
  OnOff,
  PanelModel,
  ReaderName,
  Registry,
  SettingEntry,
  SettingView,
  Source,
  Switch,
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

export interface FeatureCommandResult {
  exitCode: number;
  output: string;
}

/** `on` and `off` are the registry values; `not set` leaves the code default; `other` is a value the registry does not know. */
export type FeatureState = 'on' | 'off' | 'not set' | 'other';

export interface FeatureStatus {
  id: string;
  env: string;
  summary: string;
  state: FeatureState;
}

const SHELL_NOTE = 'settings.json holds another value; omc commands use the shell value.';
const DISABLED_NOTE = 'Turned off by OMC_DISABLE_TOOLS.';
const UNREADABLE_CONFIG = 'The config file cannot be read.';
const UNREADABLE_STATE = 'The state cannot be read.';

const APPLY_NOTE: Record<FeatureView['appliesAfter'], string> = {
  restart: 'A change applies to the next Claude Code session.',
  'next-command': 'A change applies to the next omc command.',
  now: 'A change applies now.',
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function itemsOf(text: string): string[] {
  return text
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

interface Lookup {
  value: unknown;
  source: Source;
}

/**
 * The layers that decide a variable: the shell, the project files, the user settings. `problem` names the first file that
 * cannot be read; it never quotes the file.
 */
interface Layers {
  problem?: string;
  lookup(name: string): Lookup | undefined;
  user(name: string): unknown;
}

function projectEnv(path: string): { env: Record<string, unknown>; problem?: string } {
  if (!existsSync(path)) return { env: {} };
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return { env: {}, problem: `settings.json is not valid JSON: ${path}` };
  }
  const env = (settings as { env?: unknown } | null)?.env;
  return typeof env === 'object' && env !== null && !Array.isArray(env) ? { env: env as Record<string, unknown> } : { env: {} };
}

function layersOf(deps: PanelDeps): Layers {
  const local = projectEnv(join(deps.cwd, '.claude', 'settings.local.json'));
  const project = projectEnv(join(deps.cwd, '.claude', 'settings.json'));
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
  const lookup = (name: string): Lookup | undefined => {
    if (Object.hasOwn(deps.env, name)) return { value: deps.env[name], source: 'shell' };
    if (Object.hasOwn(local.env, name)) return { value: local.env[name], source: 'project' };
    if (Object.hasOwn(project.env, name)) return { value: project.env[name], source: 'project' };
    const value = user(name);
    return value === undefined ? undefined : { value, source: 'settings' };
  };
  return { problem: userProblem ?? local.problem ?? project.problem, lookup, user };
}

interface Ctx {
  deps: PanelDeps;
  layers: Layers;
  /** Reads a config key once per panel load. */
  config(file: ConfigFile, path: string): ConfigRead;
}

function contextOf(deps: PanelDeps): Ctx {
  const cache = new Map<string, ConfigRead>();
  return {
    deps,
    layers: layersOf(deps),
    config(file, path) {
      const key = `${file}\n${path}`;
      let read = cache.get(key);
      if (read === undefined) {
        read = readConfigKey(file, path);
        cache.set(key, read);
      }
      return read;
    },
  };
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
}

/** The state an on/off switch has for a value: `custom` for a value the registry does not know. */
function classify(value: unknown, sw: OnOff): { state: ViewState; mode?: string } {
  if (typeof value !== 'string') return { state: 'custom' };
  if (value === sw.on || sw.onAlso?.includes(value) === true) return { state: 'on' };
  if (value === sw.off || sw.offAlso?.includes(value) === true) return { state: 'off' };
  if (sw.modes?.some((mode) => mode.value === value) === true) return { state: 'on', mode: value };
  return { state: 'custom' };
}

/** A config switch with a variable that wins over the file: 1 and true turn it on, 0 and false off, anything else is custom. */
function booleanText(value: unknown): ViewState {
  if (value === '1' || value === 'true') return 'on';
  if (value === '0' || value === 'false') return 'off';
  return 'custom';
}

/** The state of a variable that no layer sets: the second source of its reader when it has one, else `whenUnset`. */
function unsetState(name: string, whenUnset: WhenUnset, reader: ReaderName | undefined, ctx: Ctx): Pick<Resolved, 'state' | 'source'> {
  const read = reader === undefined ? undefined : READERS[reader];
  if (read !== undefined) {
    const env = { ...ctx.deps.env };
    delete env[name];
    const outcome = read({ env, cwd: ctx.deps.cwd, home: ctx.deps.home });
    return { state: outcome.on ? 'on' : 'off', source: outcome.source };
  }
  return { state: whenUnset.state, source: 'default' };
}

function resolveEnv(name: string, sw: OnOff, whenUnset: WhenUnset, reader: ReaderName | undefined, ctx: Ctx): Resolved {
  const revision = revisionOf(ctx.layers.user(name));
  const found = ctx.layers.lookup(name);
  if (found === undefined) return { ...unsetState(name, whenUnset, reader, ctx), canToggle: true, revision };
  const classified = classify(found.value, sw);
  const userValue = ctx.layers.user(name);
  const note = found.source === 'shell' && userValue !== undefined && userValue !== found.value ? SHELL_NOTE : undefined;
  return { state: classified.state, mode: classified.mode, source: found.source, note, canToggle: true, revision };
}

function resolveList(sw: ListSwitch, ctx: Ctx): Resolved {
  const revision = revisionOf(ctx.layers.user(sw.env));
  if (sw.env === 'OMC_ENABLE_TOOLS') {
    const disabled = ctx.layers.lookup('OMC_DISABLE_TOOLS');
    if (disabled !== undefined && typeof disabled.value === 'string' && itemsOf(disabled.value).includes(sw.item)) {
      return { state: 'off', source: disabled.source, note: DISABLED_NOTE, canToggle: true, revision };
    }
  }
  const found = ctx.layers.lookup(sw.env);
  if (found === undefined) {
    return { state: (sw.unsetItems ?? []).includes(sw.item) ? 'on' : 'off', source: 'default', canToggle: true, revision };
  }
  if (typeof found.value !== 'string') return { state: 'custom', source: found.source, canToggle: true, revision };
  return { state: itemsOf(found.value).includes(sw.item) ? 'on' : 'off', source: found.source, canToggle: true, revision };
}

function resolveConfig(sw: ConfigSwitch, whenUnset: WhenUnset, ctx: Ctx): Resolved {
  const source: Source = sw.file === 'omc-config' ? 'config-file' : 'other-file';
  const read = ctx.config(sw.file, sw.path);
  const revision = revisionOf(read.ok && read.present ? read.value : undefined);
  if (!read.ok) return { state: 'custom', source, note: UNREADABLE_CONFIG, canToggle: false, revision };
  if (sw.env !== undefined) {
    const found = ctx.layers.lookup(sw.env);
    if (found !== undefined) return { state: booleanText(found.value), source: found.source, canToggle: true, revision };
  }
  if (!read.present) return { state: whenUnset.state, source: 'default', canToggle: true, revision };
  const state: ViewState = read.value === sw.on ? 'on' : read.value === sw.off ? 'off' : 'custom';
  return { state, source, canToggle: true, revision };
}

function resolveCommand(sw: CommandSwitch, ctx: Ctx): Resolved {
  if (sw.env !== undefined) {
    const revision = revisionOf(ctx.layers.user(sw.env.env));
    const found = ctx.layers.lookup(sw.env.env);
    if (found !== undefined) {
      const classified = classify(found.value, sw.env);
      return { state: classified.state, mode: classified.mode, source: found.source, canToggle: true, revision };
    }
  }
  try {
    const read = ctx.deps.adapters[sw.adapter].read(sw.item);
    const revision = sw.env !== undefined ? revisionOf(ctx.layers.user(sw.env.env)) : revisionOf(JSON.stringify([read.state, read.mode ?? null]));
    return {
      state: read.state,
      mode: read.mode,
      note: read.note,
      source: sw.adapter === 'browser' ? 'registration' : 'other-file',
      canToggle: true,
      revision,
    };
  } catch {
    return { state: 'custom', source: 'other-file', note: UNREADABLE_STATE, canToggle: false, revision: revisionOf(undefined) };
  }
}

function resolveManual(sw: ManualSwitch, whenUnset: WhenUnset, ctx: Ctx): Resolved {
  const revision = revisionOf(sw.env === undefined ? undefined : ctx.layers.user(sw.env));
  if (sw.env !== undefined) {
    const found = ctx.layers.lookup(sw.env);
    if (found !== undefined) {
      const state: ViewState = sw.off !== undefined && found.value === sw.off ? 'off' : 'custom';
      return { state, source: found.source, canToggle: false, howTo: sw.howTo, revision };
    }
  }
  return { state: whenUnset.state, source: 'default', canToggle: false, howTo: sw.howTo, revision };
}

function resolveSwitch(sw: Switch, whenUnset: WhenUnset, reader: ReaderName | undefined, ctx: Ctx): Resolved {
  switch (sw.kind) {
    case 'env':
      return resolveEnv(sw.env, sw, whenUnset, reader, ctx);
    case 'list':
      return resolveList(sw, ctx);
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

function switchViewOf(resolved: Resolved, sw: Switch, whenUnset: WhenUnset, effects: Effect[]): SwitchView {
  return { ...resolved, modes: modesOf(sw), whenUnset, effects };
}

function settingViewOf(setting: SettingEntry, ctx: Ctx): SettingView {
  if (setting.kind === 'value') {
    return { name: setting.name, kind: 'value', isSet: ctx.layers.lookup(setting.name) !== undefined };
  }
  const control = switchViewOf(
    resolveSwitch(setting.switch, setting.whenUnset, undefined, ctx),
    setting.switch,
    setting.whenUnset,
    setting.effects,
  );
  return {
    name: setting.name,
    kind: 'option',
    isSet: isSetOf(setting.switch, ctx),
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

/** Reads every switch of the registry. It starts no program: a program is only looked for on PATH. */
function buildPanel(deps: PanelDeps): Built {
  const ctx = contextOf(deps);
  const pairs = deps.registry.features.map((feature) => ({
    feature,
    resolved: resolveSwitch(feature.switch, feature.whenUnset, feature.reader, ctx),
  }));
  const needs: NeedContext = {
    valueOf(name) {
      const found = ctx.layers.lookup(name);
      return found !== undefined && typeof found.value === 'string' ? found.value : undefined;
    },
    processEnv: deps.env,
    featureOn: (id) => pairs.some((pair) => pair.feature.id === id && pair.resolved.state === 'on'),
    config: ctx.config,
  };
  const features: FeatureView[] = pairs.map(({ feature, resolved }) => {
    const settings = deps.registry.settings.filter((setting) => setting.feature === feature.id);
    const variable = variableOf(feature.switch);
    return {
      ...switchViewOf(resolved, feature.switch, feature.whenUnset, feature.effects),
      id: feature.id,
      title: feature.title,
      summary: feature.summary,
      group: feature.group,
      missing: missingNeeds(feature.needs, needs),
      appliesAfter: appliesAfterOf(feature),
      settings: settings.map((setting) => settingViewOf(setting, ctx)),
      searchNames: [feature.id, ...(variable === undefined ? [] : [variable]), ...settings.map((setting) => setting.name)],
      docs: feature.docs,
    };
  });
  const model: PanelModel = {
    groups: GROUPS.map((group) => ({ id: group.id, title: group.title })),
    features,
    ...(ctx.layers.problem === undefined ? {} : { problem: ctx.layers.problem }),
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

/** The reason a change is not made on the current state, or undefined when it may run. */
function blockOf(change: Change, label: string, sw: Switch, view: SwitchView): string | undefined {
  if (change.expected !== view.revision) return `${label} was changed after it was read; it was not changed.`;
  if (!view.canToggle) {
    return view.howTo === undefined ? `${label} cannot be switched from here.` : `${label} is switched by hand: ${view.howTo}`;
  }
  if (change.to === 'reset' && sw.kind === 'command') return `${label} has no reset; switch it on or off.`;
  if (view.state === 'custom' && change.force !== true) {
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
}

interface CommandRun {
  index: number;
  sw: CommandSwitch;
  featureId?: string;
}

async function applyWith(
  deps: PanelDeps,
  changes: readonly Change[],
  onResult: ((result: ChangeResult) => void) | undefined,
): Promise<ChangeResult[]> {
  const { model } = buildPanel(deps);
  const results: Array<ChangeResult | undefined> = changes.map(() => undefined);
  const finish = (index: number, status: ChangeResult['status'], message: string): void => {
    const result: ChangeResult = { target: changes[index].target, status, message };
    results[index] = result;
    onResult?.(result);
  };

  const envWrites: EnvWrite[] = [];
  const configWrites: ConfigWrite[] = [];
  const commandRuns: CommandRun[] = [];

  changes.forEach((change, index) => {
    const resolution = resolveTarget(change.target, model, deps.registry);
    if (!resolution.ok) {
      finish(index, 'refused', resolution.message);
      return;
    }
    const { label, sw, view } = resolution;
    const block = blockOf(change, label, sw, view);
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
        configWrites.push({ index, sw, expected: change.expected });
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
    return (entry?.needs ?? []).some(
      (need) =>
        need.kind === 'feature' &&
        need.anyOf.every((id) => {
          const index = changes.findIndex((change) => 'feature' in change.target && change.target.feature === id);
          const result = index < 0 ? undefined : results[index];
          return result !== undefined && (result.status === 'failed' || result.status === 'refused' || result.status === 'skipped');
        }),
    );
  };
  for (const run of commandRuns) {
    if (results[run.index] !== undefined) continue;
    if (envFailed || configFailed) {
      finish(run.index, 'skipped', 'A settings file could not be written; the command did not run.');
      continue;
    }
    if (dependsOnFailed(run.featureId)) {
      finish(run.index, 'skipped', 'A feature it needs did not change; the command did not run.');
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
    finish(run.index, outcome.ok ? 'changed' : 'failed', outcome.message);
  }

  return results.map((result, index) => {
    if (result === undefined) throw new Error(`internal: change ${index} has no result`);
    return result;
  });
}

/**
 * Applies a batch of changes and returns one result per change, in order. `onResult` is called as each result is known. A change
 * is made only when the revision it was made on still matches (`expected`) and its state allows it: a `custom` value needs
 * `force`. Nothing runs after a failed write to settings.json or a config file.
 */
export function applyChanges(
  changes: readonly Change[],
  onResult?: (result: ChangeResult) => void,
): Promise<ChangeResult[]> {
  return applyWith(defaultDeps(), changes, onResult);
}

/** `applyChanges` with explicit dependencies: the tests point it at their own project, home and adapters. */
export function applyChangesWith(
  deps: PanelDeps,
  changes: readonly Change[],
  onResult?: (result: ChangeResult) => void,
): Promise<ChangeResult[]> {
  return applyWith(deps, changes, onResult);
}

/** The state of every registry feature. Throws when a settings file cannot be read. */
export function featureStatuses(): FeatureStatus[] {
  const model = loadPanel();
  if (model.problem !== undefined) throw new Error(model.problem);
  return statusesOf(model);
}

function switchLabel(sw: Switch): string {
  switch (sw.kind) {
    case 'env':
      return sw.env;
    case 'list':
      return `${sw.env}:${sw.item}`;
    case 'config':
      return `${sw.file}:${sw.path}`;
    case 'command':
      return sw.env?.env ?? `adapter:${sw.adapter}`;
    case 'manual':
      return sw.env ?? 'by hand';
  }
}

/** `on` and `off` show what the state is; `not set` means the code default decides, whatever the default is. */
function stateWordOf(view: FeatureView): FeatureState {
  if (view.state === 'custom') return 'other';
  if (view.state === 'depends' || view.source === 'default') return 'not set';
  return view.state;
}

function statusesOf(model: PanelModel): FeatureStatus[] {
  return model.features.map((view) => {
    const entry = REGISTRY.features.find((candidate) => candidate.id === view.id);
    if (entry === undefined) throw new Error(`internal: no registry entry for ${view.id}`);
    return { id: view.id, env: switchLabel(entry.switch), summary: view.summary, state: stateWordOf(view) };
  });
}

export function listFeatures(options: { json?: boolean } = {}): FeatureCommandResult {
  try {
    const model = loadPanel();
    if (model.problem !== undefined) return { exitCode: 1, output: model.problem };
    const statuses = statusesOf(model);
    if (options.json) return { exitCode: 0, output: JSON.stringify({ features: statuses }, null, 2) };
    const lines = statuses.map(
      (status) => `${status.id.padEnd(20)} ${status.state.padEnd(12)} ${status.env.padEnd(26)} ${status.summary}`,
    );
    lines.push(
      '',
      'Turn one on or off with: omc features enable|disable <id>. A change applies to the next Claude Code session.',
      '"not set" leaves the default of the code.',
    );
    return { exitCode: 0, output: lines.join('\n') };
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) };
  }
}

/**
 * Switches one feature on or off. Async because a command switch runs its command. `force` replaces a value the registry does not
 * know. Output and exit codes: 0 changed or already set, 2 refused (unknown feature, another value, changed under us), 1 failed.
 */
export async function setFeature(id: string, enabled: boolean, options: { force?: boolean } = {}): Promise<FeatureCommandResult> {
  const word = enabled ? 'on' : 'off';
  const view = loadPanel().features.find((candidate) => candidate.id === id);
  if (view === undefined) return { exitCode: 2, output: `unknown feature: ${id}; list them with: omc features list` };
  const [result] = await applyChanges([
    { target: { feature: id }, to: word, expected: view.revision, force: options.force === true },
  ]);
  switch (result.status) {
    case 'changed':
      return { exitCode: 0, output: `${id}: ${word}. ${APPLY_NOTE[view.appliesAfter]}` };
    case 'unchanged':
      return { exitCode: 0, output: `${id}: already ${word}` };
    case 'refused':
      return { exitCode: 2, output: result.message };
    case 'failed':
    case 'skipped':
      return { exitCode: 1, output: result.message };
  }
}
