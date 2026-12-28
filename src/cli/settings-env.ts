/**
 * Switches that the user sets in settings.json for the `omc` commands.
 *
 * Claude Code passes the `env` of settings.json to sessions and hooks, not to `omc`. At start this module reads the
 * user's settings.json and sets each `cli` or `both` switch that the shell does not set. Project files are never read,
 * so a project cannot switch a command on. The module is the first import of the CLI, so it loads no command module.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { REGISTRY } from '../features/feature-panel/registry.js';
import type { FeatureEntry, OnOff, SettingEntry, Switch } from '../features/feature-panel/types.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';

const SKIP_PARSE = 'OMC_CLI_SKIP_PARSE';
const HOOK_ARG = '--hook=';

export interface SettingsSwitchInput {
  /** The environment of the process. Loaded values are set here. */
  env: NodeJS.ProcessEnv;
  argv: readonly string[];
  /** The config directory whose settings.json is read. */
  configDir: string;
  features: readonly FeatureEntry[];
  settings: readonly SettingEntry[];
  /** Receives the one fixed line for a file that cannot be read. */
  reportError: (line: string) => void;
}

type Accepts = (value: string) => boolean;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
 * The variables that `omc` may load, each with the test of the values the registry knows. Only features outside the
 * `session` surface count, with their options. A `list` variable takes a comma-separated list of its known items.
 * Config and manual switches name no value that the registry knows, so they load nothing.
 */
function loadableVariables(features: readonly FeatureEntry[], settings: readonly SettingEntry[]): Map<string, Accepts> {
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
  return accepts;
}

/**
 * The env object of the user's settings.json. A missing file or a file without an env object gives {}. A file that cannot
 * be read is reported with one fixed line, and gives {} so that the command goes on.
 */
function readUserEnv(path: string, reportError: (line: string) => void): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') reportError(`settings.json could not be read: ${path}`);
    return {};
  }
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    reportError(`settings.json is not valid JSON: ${path}`);
    return {};
  }
  const env = isRecord(data) ? data.env : undefined;
  return isRecord(env) ? env : {};
}

/**
 * Sets in `input.env` each switch of the user's settings.json that the shell does not set (a shell value wins, also an
 * empty one) and that the registry knows. Returns the switches it set. Nothing happens when OMC_CLI_SKIP_PARSE is set
 * or when the first argument is a hook call.
 */
export function loadSettingsSwitches(input: SettingsSwitchInput): Map<string, string> {
  const loaded = new Map<string, string>();
  if (input.env[SKIP_PARSE] || input.argv[2]?.startsWith(HOOK_ARG)) return loaded;

  const fileEnv = readUserEnv(join(input.configDir, 'settings.json'), input.reportError);
  const names = Object.keys(fileEnv).filter(
    (name) => name.startsWith('OMC_') && input.env[name] === undefined && typeof fileEnv[name] === 'string',
  );
  if (names.length === 0) return loaded;

  const accepts = loadableVariables(input.features, input.settings);
  for (const name of names) {
    const value = fileEnv[name] as string;
    if (!accepts.get(name)?.(value)) continue;
    loaded.set(name, value);
    input.env[name] = value;
  }
  return loaded;
}

/** The switches that the user set in settings.json, by variable name. Set on process.env when the module loads. */
export const loadedFromSettings: ReadonlyMap<string, string> = loadSettingsSwitches({
  env: process.env,
  argv: process.argv,
  configDir: getClaudeConfigDir(),
  features: REGISTRY.features,
  settings: REGISTRY.settings,
  reportError: (line) => process.stderr.write(`${line}\n`),
});

/** The environment for a child that `omc` starts itself: the loaded switches, overridden by the values of `env`. */
export function withLoadedSwitches(loaded: Record<string, string>, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...loaded, ...env };
}

/**
 * Removes from `env` the switches that were loaded from settings.json, and returns them. A value that changed after the
 * load is left in place. The child of a command that uses another config dir must not get the switches of this one.
 */
export function takeLoadedSwitches(
  env: NodeJS.ProcessEnv = process.env,
  loaded: ReadonlyMap<string, string> = loadedFromSettings,
): Record<string, string> {
  const taken: Record<string, string> = {};
  for (const [name, value] of loaded) {
    if (env[name] !== value) continue;
    taken[name] = value;
    delete env[name];
  }
  return taken;
}
