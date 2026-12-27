/**
 * The OMC features that `omc features list|enable|disable` shows and switches. Each group file lists the features and settings
 * of one group; `buildRegistry` joins them and refuses a clash between two entries.
 */

import type { FeatureEntry, GroupFile, Registry, SettingEntry, Switch } from './types.js';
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

/**
 * Whether omc may load the variable from settings.json: a switch or a setting of a command-line or both feature. The loader checks
 * the value itself; this only names the variables that a command reads from the file.
 */
export function loadedBySettings(registry: Registry, name: string): boolean {
  const cliOrBoth = (id: string): boolean => registry.features.some((feature) => feature.id === id && feature.surface !== 'session');
  return (
    registry.features.some((feature) => feature.surface !== 'session' && variableOf(feature.switch) === name) ||
    registry.settings.some((setting) => setting.kind === 'option' && setting.name === name && cliOrBoth(setting.feature))
  );
}

/**
 * Whether a feature reads the session layers for `name`: the shell, the project files and settings.json. A session or both feature always
 * does. A command-line feature does only for an env need that the session reads (`readBy: 'session'`).
 */
export function readsSessionLayers(feature: FeatureEntry, name: string): boolean {
  if (feature.surface !== 'cli') return true;
  return feature.needs.some((need) => need.kind === 'env' && need.readBy === 'session' && need.anyOf.includes(name));
}

/** Whether a feature sees the value of `name` that settings.json holds: the session layers, or a variable that omc loads. */
export function settingsValueSeen(feature: FeatureEntry, registry: Registry, name: string): boolean {
  return readsSessionLayers(feature, name) || loadedBySettings(registry, name);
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
