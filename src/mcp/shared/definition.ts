/**
 * The definition of a shared MCP server: its values with the ${VAR} references expanded, the environment its child
 * process gets, and the HMAC name that tells two definitions apart. It imports nothing from the CLI, so the shared
 * bridge can use it on its own.
 */
import { createHmac } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { findExecutable } from '../../lib/find-executable.js';
import { stableStringify } from '../../lib/stable-hash.js';

/** The variables Claude Code gives a stdio server of a plugin, and substitutes in its entry. */
export interface PluginVariables {
  /** CLAUDE_PLUGIN_ROOT: the install path of the plugin. */
  root: string;
  /** CLAUDE_PLUGIN_DATA: <Claude config directory>/plugins/data/<id>, where <id> has every character outside [A-Za-z0-9_-] replaced by '-'. */
  data: string;
  /** CLAUDE_PROJECT_DIR: the working directory. */
  projectDir: string;
}

/** A ${VAR} with no value and no default. The message names the variable, never a value. */
export class UnsetVariableError extends Error {
  readonly variable: string;

  constructor(variable: string) {
    super(`${variable} is not set`);
    this.name = 'UnsetVariableError';
    this.variable = variable;
  }
}

/** A shared server's definition as the config writes it. Values may hold ${VAR} references. */
export interface SharedDefinition {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Session variables the child gets under the same names. */
  passEnv?: string[];
}

/**
 * A definition with its values expanded and its program found. `env` is the child's environment. `fingerprintEnv` is
 * the part of it that tells two processes apart: PATH and TERM only appear when the definition names them.
 */
export interface ResolvedSharedDefinition {
  program: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  fingerprintEnv: Record<string, string>;
}

const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** The value of a plugin variable for a plugin's server; undefined for any other name. */
function pluginVariableOf(variable: string, pluginVariables: PluginVariables | undefined): string | undefined {
  switch (variable) {
    case 'CLAUDE_PLUGIN_ROOT':
      return pluginVariables?.root;
    case 'CLAUDE_PLUGIN_DATA':
      return pluginVariables?.data;
    case 'CLAUDE_PROJECT_DIR':
      return pluginVariables?.projectDir;
    default:
      return undefined;
  }
}

/**
 * A ${VAR:-default} takes the default when VAR is unset or empty, as in POSIX shells. The plugin variables resolve for a
 * plugin's server, and any other name from the environment.
 * @throws UnsetVariableError when a variable has no value and no default.
 */
export function expandVariables(value: string, pluginVariables?: PluginVariables): string {
  return value.replace(VARIABLE, (_match, variable: string, fallback: string | undefined) => {
    const resolved = pluginVariableOf(variable, pluginVariables) ?? process.env[variable];
    if (fallback !== undefined && (resolved === undefined || resolved === '')) return fallback;
    if (resolved === undefined) throw new UnsetVariableError(variable);
    return resolved;
  });
}

/**
 * The child's environment: the SDK's default set without TERM, the session's copies of the pass_env names, then the
 * definition's env. A name the session does not set is left out of pass_env.
 */
function childEnvironment(
  explicit: Record<string, string>,
  passEnv: readonly string[],
): { env: Record<string, string>; fingerprintEnv: Record<string, string> } {
  const inherited = getDefaultEnvironment();
  delete inherited.TERM;
  const passed: Record<string, string> = {};
  for (const name of passEnv) {
    const value = process.env[name];
    if (value !== undefined) passed[name] = value;
  }
  const env = { ...inherited, ...passed, ...explicit };
  const named = (key: string): boolean => key in explicit || key in passed;
  const fingerprintEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => (key !== 'PATH' && key !== 'TERM') || named(key)),
  );
  return { env, fingerprintEnv };
}

/**
 * Expands a shared server's definition and finds its program on the PATH its child gets.
 * @throws Error naming the server and the variable when a variable is unset, or naming the command as written when
 * the program is not found. A value is never part of either message.
 */
export function resolveSharedDefinition(name: string, definition: SharedDefinition): ResolvedSharedDefinition {
  try {
    const explicit = Object.fromEntries(
      Object.entries(definition.env ?? {}).map(([key, value]): [string, string] => [key, expandVariables(value)]),
    );
    const args = (definition.args ?? []).map((arg) => expandVariables(arg));
    const cwd = definition.cwd === undefined ? homedir() : resolve(homedir(), expandVariables(definition.cwd));
    const { env, fingerprintEnv } = childEnvironment(explicit, definition.passEnv ?? []);
    const program = findExecutable(expandVariables(definition.command), cwd, env.PATH);
    if (program === null) {
      throw new Error(`Shared MCP server "${name}" cannot start: ${definition.command} was not found on PATH.`);
    }
    return { program, args, cwd, env, fingerprintEnv };
  } catch (error) {
    if (error instanceof UnsetVariableError) {
      throw new Error(`Shared MCP server "${name}" needs the variable ${error.variable}, which is not set in this session.`);
    }
    throw error;
  }
}

/**
 * The 12-character name of a shared process: HMAC-SHA256 over the server name, its resolved definition and the program
 * path. The key is the per-user secret, so the name does not reveal the definition.
 */
export function sharedDefinitionHash(key: Buffer, name: string, resolved: ResolvedSharedDefinition): string {
  const text = stableStringify(
    { name, program: resolved.program, args: resolved.args, cwd: resolved.cwd, env: resolved.fingerprintEnv },
    'code-unit',
  );
  return createHmac('sha256', key).update(text).digest('hex').slice(0, 12);
}
