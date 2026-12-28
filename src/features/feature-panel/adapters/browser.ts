/**
 * The `browser` adapter of the feature panel: the user-scope MCP server `omc-browser` that `scripts/browser-mcp.mjs enable`
 * registers. `read` looks at claude's config file and starts no program. `apply` runs the launcher's enable or disable in a
 * child process and returns a short message; the launcher's output is not shown, because it can name values from the file.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { getRuntimePackageRoot } from '../../../utils/package-dir.js';
import type { FeatureAdapter, ViewState } from '../types.js';

const execFileAsync = promisify(execFile);
const SERVER_NAME = 'omc-browser';
const APPLY_TIMEOUT_MS = 120_000;
const APPLY_MAX_OUTPUT_BYTES = 1024 * 1024;

// Fixed sentences only: the panel never prints a value read from the config file.
export const NOTE = {
  unreadable: 'The claude config file cannot be read.',
  transport: 'Registered with a transport other than stdio.',
  variables: 'Registered with environment variables.',
  command: 'Registered with a command other than node.',
  args: 'Registered with arguments the panel does not write.',
  otherScript: 'Registered with the script of another install. Run enable again to point it here.',
};

interface ConfigEntry {
  type?: unknown;
  url?: unknown;
  env?: unknown;
  command?: unknown;
  args?: unknown;
}

interface Reading {
  state: ViewState;
  note?: string;
}

/** The launcher of this install. Resolved on use, because importing the installer module reads its package.json. */
export function browserLauncherPath(): string {
  return join(getRuntimePackageRoot(), 'scripts', 'browser-mcp.mjs');
}

/**
 * The user-scope entry of omc-browser, or null. claude keeps it in .claude.json: in CLAUDE_CONFIG_DIR when that is set, else in
 * the home folder. The file is parsed here, so no claude program starts. Throws when the file cannot be read or parsed.
 */
function readUserEntry(): ConfigEntry | null {
  const file = join(process.env.CLAUDE_CONFIG_DIR?.trim() || homedir(), '.claude.json');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const config = JSON.parse(text) as { mcpServers?: Record<string, ConfigEntry> } | null;
  return config?.mcpServers?.[SERVER_NAME] ?? null;
}

/**
 * The profile the registered omc-browser entry runs with: the value after --profile in its args. Undefined when no entry names one,
 * or when the claude config file cannot be read.
 */
export function registeredBrowserProfile(): string | undefined {
  let entry: ConfigEntry | null;
  try {
    entry = readUserEntry();
  } catch {
    return undefined;
  }
  const args = entry?.args;
  if (!Array.isArray(args)) return undefined;
  const index = args.indexOf('--profile');
  const name = index === -1 ? undefined : args[index + 1];
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined;
}

/** Classifies the entry the way `enable` writes it: `node <script> run [--profile <name>]`, stdio, no variables. */
function classify(entry: ConfigEntry): Reading {
  if ((entry.type ?? 'stdio') !== 'stdio' || entry.url !== undefined) return { state: 'custom', note: NOTE.transport };
  const variables = entry.env ?? {};
  if (typeof variables !== 'object' || Array.isArray(variables) || Object.keys(variables).length > 0) {
    return { state: 'custom', note: NOTE.variables };
  }
  if (entry.command !== 'node') return { state: 'custom', note: NOTE.command };
  const args = entry.args ?? [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) return { state: 'custom', note: NOTE.args };
  const words = args as string[];
  const shape = words.length === 2 || (words.length === 4 && words[2] === '--profile');
  if (words[1] !== 'run' || !shape) return { state: 'custom', note: NOTE.args };
  if (resolve(words[0]) !== resolve(browserLauncherPath())) return { state: 'custom', note: NOTE.otherScript };
  return { state: 'on' };
}

export const browserAdapter: FeatureAdapter = {
  read(): Reading {
    let entry: ConfigEntry | null;
    try {
      entry = readUserEntry();
    } catch {
      return { state: 'custom', note: NOTE.unreadable };
    }
    return entry === null ? { state: 'off' } : classify(entry);
  },

  async apply(to, opts) {
    const command = to === 'on' ? 'enable' : 'disable';
    const args = to === 'on' && opts.item ? [command, '--profile', opts.item] : [command];
    try {
      await execFileAsync(process.execPath, [browserLauncherPath(), ...args], {
        env: opts.env,
        windowsHide: true,
        timeout: APPLY_TIMEOUT_MS,
        maxBuffer: APPLY_MAX_OUTPUT_BYTES,
      });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const exit = typeof code === 'number' ? ` (exit ${code})` : '';
      return {
        ok: false,
        message: `The launcher's ${command} failed${exit}. Run it in a terminal to see its output; the browser skill lists the commands.`,
      };
    }
    return {
      ok: true,
      message: to === 'on' ? 'Registered. Restart Claude Code to load it.' : 'Removed. Restart Claude Code to unload it.',
    };
  },
};
