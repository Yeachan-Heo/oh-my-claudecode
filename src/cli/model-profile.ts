/**
 * `omc model-profile`: list, show and activate named model profiles.
 *
 * `--use` writes activeModelProfile with jsonc-parser, so comments and other
 * keys in the config file survive. The file is replaced atomically.
 */

import { existsSync, readFileSync, realpathSync } from 'fs';
import { dirname } from 'path';
import { applyEdits, modify } from 'jsonc-parser';
import { atomicWriteFileSync, ensureDirSync } from '../lib/atomic-write.js';
import { getConfigPaths, loadConfig, loadJsoncFile } from '../config/loader.js';
import { listModelProfileNames, selectModelProfileName } from '../config/model-profiles.js';
import type { PluginConfig } from '../shared/types.js';

export interface ModelProfileCommandOptions {
  list?: boolean;
  show?: boolean;
  use?: boolean;
  project?: boolean;
}

export interface ModelProfileCommandResult {
  exitCode: number;
  stdout: string[];
  stderr: string[];
}

/** Line for `omc config`: the active profile and its main model, or undefined. */
export function describeActiveModelProfile(
  config: PluginConfig,
  envName: string | undefined = process.env.OMC_MODEL_PROFILE,
): string | undefined {
  const name = selectModelProfileName(config, envName);
  if (!name) return undefined;
  const profile = config.modelProfiles?.[name];
  if (!profile) return `Active model profile: ${name} (not defined)`;
  return profile.main
    ? `Active model profile: ${name} (main: ${profile.main})`
    : `Active model profile: ${name}`;
}

/**
 * Write activeModelProfile to the user config, or to the project config with
 * `project`. Refuses names that no config file defines. A user-scope activation
 * needs the name in the user config itself: the user config is read in every
 * directory, and a name that only one project defines would break it there.
 * A project-scope activation needs the name in the project config itself: the
 * project config is committed and read on other machines, where a name from the
 * user config alone would break loadConfig. A symlinked config file is written
 * through, so the link stays. Returns the file written.
 */
export function setActiveModelProfile(name: string, options: { project: boolean; cwd: string }): string {
  const paths = getConfigPaths(options.cwd);
  const userNames = Object.keys(loadJsoncFile(paths.user)?.modelProfiles ?? {});
  const projectNames = Object.keys(loadJsoncFile(paths.project)?.modelProfiles ?? {});
  const known = new Set([...userNames, ...projectNames]);
  if (!known.has(name)) {
    throw new Error(`Model profile "${name}" is not defined. Defined: ${[...known].join(', ') || 'none'}`);
  }
  if (!options.project && !userNames.includes(name)) {
    throw new Error(`Model profile "${name}" is defined only in the project config; use --project to make it active there`);
  }
  if (options.project && !projectNames.includes(name)) {
    throw new Error(`Model profile "${name}" is defined only in the user config; define it in the project config to make it active there`);
  }

  const configPath = options.project ? paths.project : paths.user;
  const target = existsSync(configPath) ? realpathSync(configPath) : configPath;
  const text = existsSync(target) ? readFileSync(target, 'utf-8') : '';
  const source = text.trim() ? text : '{}\n';
  const edits = modify(source, ['activeModelProfile'], name, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
  });
  ensureDirSync(dirname(target));
  atomicWriteFileSync(target, applyEdits(source, edits));
  return target;
}

/**
 * Warning lines when the profile that is active in `cwd` is not `name` after a write: OMC_MODEL_PROFILE or the project config
 * takes precedence over the user config that --use wrote.
 */
function overriddenWarning(name: string, cwd: string, envName: string | undefined): string[] {
  let config: PluginConfig;
  try {
    config = loadConfig(cwd);
  } catch {
    return []; // An unreadable config is reported by the next command that loads it.
  }
  const effective = selectModelProfileName(config, envName);
  if (effective === name) return [];
  const source = envName ? `OMC_MODEL_PROFILE=${envName}` : 'the project config';
  return [`Warning: the active model profile here is ${effective ? `"${effective}"` : 'none'}, because ${source} overrides "${name}".`];
}

/**
 * Run `omc model-profile`. Usage errors and unknown names give exit code 2 and
 * leave the config files unchanged.
 */
export function runModelProfileCommand(
  name: string | undefined,
  options: ModelProfileCommandOptions,
  cwd: string = process.cwd(),
  envName: string | undefined = process.env.OMC_MODEL_PROFILE,
): ModelProfileCommandResult {
  const usageError = (message: string): ModelProfileCommandResult => ({ exitCode: 2, stdout: [], stderr: [message] });

  if (options.use) {
    if (!name) return usageError('--use needs a profile name: omc model-profile <name> --use');
    try {
      const target = setActiveModelProfile(name, { project: Boolean(options.project), cwd });
      return {
        exitCode: 0,
        stdout: [`Active model profile "${name}" written to ${target}`],
        stderr: overriddenWarning(name, cwd, envName),
      };
    } catch (error) {
      return usageError((error as Error).message);
    }
  }

  let config: PluginConfig;
  try {
    config = loadConfig(cwd);
  } catch (error) {
    // An activeModelProfile naming no profile makes loadConfig throw; the message names it, and --use can repair it.
    return usageError((error as Error).message);
  }
  const names = listModelProfileNames(config);
  const active = selectModelProfileName(config, envName);

  if (options.list || (!name && !options.show)) {
    if (names.length === 0) {
      return { exitCode: 0, stdout: ['No model profiles defined. Add modelProfiles to the user or project config.'], stderr: [] };
    }
    const lines = names.map((profileName) => {
      const main = config.modelProfiles?.[profileName]?.main;
      return `${profileName === active ? '*' : ' '} ${profileName}${main ? ` (main: ${main})` : ''}`;
    });
    return { exitCode: 0, stdout: lines, stderr: [] };
  }

  const target = name ?? active;
  if (!target) return usageError('No active model profile. Name one: omc model-profile <name> --show');
  const profile = config.modelProfiles?.[target];
  if (!profile) {
    return usageError(`Model profile "${target}" is not defined. Defined: ${names.join(', ') || 'none'}`);
  }
  return { exitCode: 0, stdout: [`Profile "${target}":`, JSON.stringify(profile, null, 2)], stderr: [] };
}
