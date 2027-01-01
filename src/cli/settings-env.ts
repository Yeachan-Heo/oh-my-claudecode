/**
 * Switches that the user sets in settings.json for the `omc` commands.
 *
 * Claude Code passes the `env` of settings.json to sessions and hooks, not to `omc`. At start this module reads the
 * user's settings.json and sets each `cli` or `both` switch, and each `readByOmc` value, that the shell does not set. Project files are never read,
 * so a project cannot switch a command on. The module is the first import of the CLI, so it loads no command module.
 */

import { loadableVariables, REGISTRY } from '../features/feature-panel/registry.js';
import type { FeatureEntry, SettingEntry } from '../features/feature-panel/types.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { userSettingsEnv } from '../utils/user-settings-env.js';

const SKIP_PARSE = 'OMC_CLI_SKIP_PARSE';
const HOOK_ARG = '--hook=';
const SERVICE_MARKERS = ['OMC_SERVICE', 'OMC_SERVICE_NAME', 'OMC_SERVICE_LAUNCHER'];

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

/**
 * Sets in `input.env` each switch of the user's settings.json that the shell does not set (a shell value wins, also an
 * empty one) and that the registry knows. Returns the switches it set. Under a service (OMC_SERVICE=1) it also returns each
 * settings.json value that the environment already holds, and the service markers, so that they can be kept from tmux.
 * Nothing happens when OMC_CLI_SKIP_PARSE is set or when the first argument is a hook call.
 */
export function loadSettingsSwitches(input: SettingsSwitchInput): Map<string, string> {
  const loaded = new Map<string, string>();
  if (input.env[SKIP_PARSE] || input.argv[2]?.startsWith(HOOK_ARG)) return loaded;

  const { env: fileEnv, problem } = userSettingsEnv(input.configDir);
  if (problem !== undefined) input.reportError(problem);

  // The service keeps its state folder in settings.json, also when the shell sets another one. It is not a switch, so it is not in `loaded`.
  const home = fileEnv.OMC_HOME;
  if (input.argv[2] === 'service' && typeof home === 'string') input.env.OMC_HOME = home;

  // Under a service the launcher has put the settings.json values into the environment. They are the values tmux must not get.
  if (input.env.OMC_SERVICE === '1') {
    for (const name of Object.keys(fileEnv)) {
      const value = fileEnv[name];
      if (name.startsWith('OMC_') && name !== 'OMC_HOME' && typeof value === 'string' && input.env[name] === value) {
        loaded.set(name, value);
      }
    }
    for (const name of SERVICE_MARKERS) {
      const marker = input.env[name];
      if (marker !== undefined) loaded.set(name, marker);
    }
  }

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
