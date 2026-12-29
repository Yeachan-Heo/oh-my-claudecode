/**
 * The OMC features that `omc features list|enable|disable` shows and switches. Each group file lists the features and settings
 * of one group; `buildRegistry` joins them and refuses a clash between two entries.
 */

import { leafNeeds, type FeatureEntry, type GroupFile, type OnOff, type Registry, type SettingEntry, type Switch } from './types.js';
import browser from './entries/browser.js';
import code from './entries/code.js';
import config from './entries/config.js';
import cost from './entries/cost.js';
import git from './entries/git.js';
import longRunning from './entries/long-running.js';
import memory from './entries/memory.js';
import messages from './entries/messages.js';
import models from './entries/models.js';
import planning from './entries/planning.js';
import safety from './entries/safety.js';
import sessions from './entries/sessions.js';
import teams from './entries/teams.js';
import toolGroups from './entries/tool-groups.js';

/** The variable that a switch reads, or undefined when the switch names none. */
export function variableOf(sw: Switch): string | undefined {
  switch (sw.kind) {
    case 'env':
    case 'list':
    case 'config':
    case 'manual':
      return sw.env;
    case 'command':
      return sw.env?.env;
  }
}

export type Accepts = (value: string) => boolean;

function addTo(map: Map<string, Set<string>>, name: string, value: string): void {
  let set = map.get(name);
  if (set === undefined) {
    set = new Set();
    map.set(name, set);
  }
  set.add(value);
}

/** The values of one on/off switch: its on and off values, and the value of each mode. */
function onOffValues(onOff: OnOff): string[] {
  return [
    onOff.on,
    onOff.off,
    ...(onOff.onAlso ?? []),
    ...(onOff.offAlso ?? []),
    ...(onOff.modes ?? []).map((mode) => mode.value),
  ];
}

/**
 * The variables that omc loads from settings.json, each with the test of the values the registry knows. Only features outside the
 * `session` surface count, with their options. A `list` variable takes a comma-separated list of its known items. A value setting
 * or a manual switch with `readByOmc` takes any text that is not blank, and only when its feature is outside the `session` surface.
 * Config and manual switches name no value that the registry knows, so they load nothing. The loader and the panel share this test.
 */
export function loadableVariables(features: readonly FeatureEntry[], settings: readonly SettingEntry[]): Map<string, Accepts> {
  const cli = features.filter((feature) => feature.surface !== 'session');
  const cliIds = new Set(cli.map((feature) => feature.id));
  const switches: Switch[] = [
    ...cli.map((feature) => feature.switch),
    ...settings.flatMap((setting) => (setting.kind === 'option' && cliIds.has(setting.feature) ? [setting.switch] : [])),
  ];

  const values = new Map<string, Set<string>>();
  const items = new Map<string, Set<string>>();
  for (const sw of switches) {
    if (sw.kind === 'list') {
      addTo(items, sw.env, sw.item);
    } else if (sw.kind === 'env') {
      for (const value of onOffValues(sw)) addTo(values, sw.env, value);
    } else if (sw.kind === 'command' && sw.env !== undefined) {
      for (const value of onOffValues(sw.env)) addTo(values, sw.env.env, value);
    }
  }

  const accepts = new Map<string, Accepts>();
  for (const [name, known] of values) accepts.set(name, (value) => known.has(value));
  for (const [name, known] of items) {
    accepts.set(name, (value) => {
      const tokens = value.split(',').map((token) => token.trim());
      return tokens.every((token) => token !== '' && known.has(token));
    });
  }
  for (const sw of switches) {
    if (sw.kind === 'manual' && sw.readByOmc === true && sw.env !== undefined) {
      accepts.set(sw.env, (value) => value.trim() !== '');
    }
  }
  for (const setting of settings) {
    if (setting.kind === 'value' && setting.readByOmc === true && cliIds.has(setting.feature)) {
      accepts.set(setting.name, (value) => value.trim() !== '');
    }
  }
  return accepts;
}

/**
 * Whether omc loads `name` from settings.json with `value`: a switch or a setting of a command-line or both feature, and a value that
 * the registry knows. The name alone is not enough; the loader rejects any other value.
 */
export function loadedBySettings(registry: Registry, name: string, value: unknown): boolean {
  return typeof value === 'string' && loadableVariables(registry.features, registry.settings).get(name)?.(value) === true;
}

/**
 * Whether a feature reads the session layers for `name`: the shell, the project files and settings.json. A session or both feature always
 * does. A command-line feature does only for an env need that the session reads (`readBy: 'session'`), also one inside an `any`.
 */
export function readsSessionLayers(feature: FeatureEntry, name: string): boolean {
  if (feature.surface !== 'cli') return true;
  return feature.needs.flatMap(leafNeeds).some((need) => need.kind === 'env' && need.readBy === 'session' && need.anyOf.includes(name));
}

/** Whether a feature sees the value of `name` that settings.json holds: the session layers, or a value that omc loads. */
export function settingsValueSeen(feature: FeatureEntry, registry: Registry, name: string, value: unknown): boolean {
  return readsSessionLayers(feature, name) || loadedBySettings(registry, name, value);
}

/** The name two switches must not share. A list item shares its variable with the other items, so it is named with its item. */
function claimKey(sw: Switch): string | undefined {
  const name = variableOf(sw);
  if (name === undefined) return undefined;
  return sw.kind === 'list' ? `${name}:${sw.item}` : name;
}

/**
 * Joins the group files into one registry. Throws when two features share an id, or when two switches (or a setting's name)
 * share a variable, and names both owners.
 */
export function buildRegistry(files: readonly GroupFile[]): Registry {
  const features: FeatureEntry[] = [];
  const settings: SettingEntry[] = [];
  const internal: GroupFile['internal'] = [];
  const featureIds = new Set<string>();
  const claimed = new Map<string, string>();
  const claim = (key: string, owner: string): void => {
    const first = claimed.get(key);
    if (first !== undefined) throw new Error(`duplicate variable ${key}: ${first} and ${owner} both use it`);
    claimed.set(key, owner);
  };

  for (const file of files) {
    for (const feature of file.features) {
      if (featureIds.has(feature.id)) throw new Error(`duplicate feature id: ${feature.id}`);
      featureIds.add(feature.id);
      const key = claimKey(feature.switch);
      if (key !== undefined) claim(key, `feature ${feature.id}`);
      features.push(feature);
    }
    for (const setting of file.settings) {
      if (setting.kind === 'option') {
        const key = claimKey(setting.switch);
        if (key !== undefined) claim(key, `setting ${setting.name}`);
      } else {
        claim(setting.name, `setting ${setting.name}`);
      }
      settings.push(setting);
    }
    internal.push(...file.internal);
  }
  return { features, settings, internal };
}

const ENTRY_FILES: readonly GroupFile[] = [
  memory,
  messages,
  browser,
  teams,
  planning,
  longRunning,
  safety,
  code,
  git,
  cost,
  models,
  sessions,
  toolGroups,
  config,
];

const joined = buildRegistry(ENTRY_FILES);

/** Every feature, setting and internal name of the group files. Frozen. */
export const REGISTRY: Registry = Object.freeze({
  features: Object.freeze(joined.features),
  settings: Object.freeze(joined.settings),
  internal: Object.freeze(joined.internal),
});

/** The features of REGISTRY. Frozen. */
export const FEATURE_REGISTRY: readonly FeatureEntry[] = REGISTRY.features;
