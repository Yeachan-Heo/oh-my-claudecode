/**
 * Reads the environment of a running Claude process and writes the one-shot launcher that starts it again with the same
 * environment. Values live only in the launcher file (directory 0700, file 0600), which removes itself before it runs the
 * program. They never appear in argv or in errors. The one exception is the CLAUDE_CONFIG_DIR path that
 * `manualResumeCommand` writes into the command a person runs by hand.
 */

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { shellQuote } from '../team/tmux-session.js';

export type SessionEnvironment =
  | { ok: true; env: Record<string, string>; omitted: string[] }
  | { ok: false; reason: string };

export interface RestartLauncher {
  path: string;
  argv: string[];
  remove(): void;
}

const execFileAsync = promisify(execFile);

/** Names a POSIX `sh` cannot export: readonly or shell-managed variables, and `__proto__`. Their values are not carried over. */
const NOT_EXPORTABLE = new Set(['UID', 'EUID', 'PPID', 'SHELLOPTS', 'BASHOPTS', 'BASH_VERSINFO', '__proto__']);
const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A `NAME=value` word of the ps output. The name may hold any character but `=`, so an invalid name is still seen. */
const ASSIGNMENT = /^([A-Za-z_][^=]*)=([\s\S]*)$/;
/** Shell functions exported by bash. They belong to the shell, not to the session, so they are not reported as omitted. */
const BASH_FUNCTION_PREFIX = 'BASH_FUNC_';
/** The variable of the account the session runs under. A value that cannot be restored exactly is refused for it. */
const ACCOUNT_VARIABLE = 'CLAUDE_CONFIG_DIR';
/** What ps prints for bytes it escapes on macOS: `^X` for control characters, `M-` for meta characters, `\NNN` for octal. */
const PS_ESCAPE = /\^|M-|\\[0-7]{3}/;
const PS_TIMEOUT_MS = 3_000;

function isExportable(name: string): boolean {
  return SHELL_NAME.test(name) && !NOT_EXPORTABLE.has(name);
}

/**
 * Reads the environment of `pid`. The environment must belong to the pane `paneId`: it has HOME, PATH and a matching
 * TMUX_PANE. On macOS the environment comes from `ps -E`, read after the arguments that `ps` prints without it; on Linux
 * from `/proc/<pid>/environ`. Names the launcher does not carry over are listed in `omitted`, without their values.
 */
export async function readSessionEnvironment(pid: number, paneId: string): Promise<SessionEnvironment> {
  if (process.platform === 'linux') {
    let raw: string;
    try {
      raw = (await readFile(`/proc/${pid}/environ`)).toString('utf8');
    } catch {
      return { ok: false, reason: 'environment_unreadable' };
    }
    return sessionEnvironment(parseNulEnvironment(raw), paneId);
  }
  if (process.platform === 'darwin') {
    let command: string;
    let withEnvironment: string;
    try {
      command = await psOutput(['-ww', '-o', 'command=', '-p', String(pid)]);
      withEnvironment = await psOutput(['-E', '-ww', '-o', 'command=', '-p', String(pid)]);
    } catch {
      return { ok: false, reason: 'environment_unreadable' };
    }
    return parseDarwinProcessEnvironment(command, withEnvironment, paneId);
  }
  return { ok: false, reason: 'unsupported_platform' };
}

async function psOutput(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('ps', args, { encoding: 'utf8', timeout: PS_TIMEOUT_MS });
  return stdout;
}

function parseNulEnvironment(text: string): Map<string, string> {
  const variables = new Map<string, string>();
  for (const entry of text.split('\0')) {
    const equals = entry.indexOf('=');
    if (equals <= 0) continue;
    const name = entry.slice(0, equals);
    if (!variables.has(name)) variables.set(name, entry.slice(equals + 1));
  }
  return variables;
}

interface PsEntry {
  name: string;
  value: string;
  /** Whether words that are not assignments were added to the value, i.e. the value has a space in it. */
  joined: boolean;
}

/**
 * Parses the output of `ps -E -ww -o command=` on macOS, given the output of `ps -ww -o command=` for the same process.
 * The environment is read only after the arguments, which must be the start of the output followed by a space, so an
 * argument that looks like `NAME=value` is never taken for a variable. A word that is not an assignment belongs to the
 * value before it, since ps prints the spaces of a value unchanged. A word with `=` after a space is taken for a new
 * variable, so it can cut the value before it short. The parser cannot see that; the caller detects it by comparing the
 * names it receives with the names it expects. ps escapes control and meta bytes: the value of the account variable is
 * refused when it has one, and other values are restored as ps prints them. The account variable is also refused when it
 * has a space. A name that is set twice is refused for any name, since the right value cannot be told apart.
 */
export function parseDarwinProcessEnvironment(command: string, output: string, paneId: string): SessionEnvironment {
  const prefix = command.replace(/\n$/, '');
  const text = output.replace(/\n$/, '');
  if (text === prefix) return { ok: false, reason: 'environment_hidden' };
  if (!text.startsWith(`${prefix} `)) return { ok: false, reason: 'environment_ambiguous' };
  const entries: PsEntry[] = [];
  for (const word of text.slice(prefix.length + 1).split(' ')) {
    const match = ASSIGNMENT.exec(word);
    if (match) {
      entries.push({ name: match[1], value: match[2], joined: false });
      continue;
    }
    const last = entries[entries.length - 1] as PsEntry | undefined;
    if (!last) return { ok: false, reason: 'environment_ambiguous' };
    last.value = `${last.value} ${word}`;
    last.joined = true;
  }
  const variables = new Map<string, string>();
  for (const entry of entries) {
    if (variables.has(entry.name)) return { ok: false, reason: 'environment_ambiguous' };
    if (entry.name === ACCOUNT_VARIABLE) {
      if (entry.joined) return { ok: false, reason: 'environment_ambiguous' };
      if (PS_ESCAPE.test(entry.value)) return { ok: false, reason: 'environment_escaped' };
    }
    variables.set(entry.name, entry.value);
  }
  return sessionEnvironment(variables, paneId);
}

function sessionEnvironment(variables: ReadonlyMap<string, string>, paneId: string): SessionEnvironment {
  const env: Record<string, string> = {};
  const omitted: string[] = [];
  for (const [name, value] of variables) {
    if (isExportable(name)) env[name] = value;
    else if (!name.startsWith(BASH_FUNCTION_PREFIX)) omitted.push(name);
  }
  if (!env.HOME || !env.PATH || !env.TMUX_PANE) return { ok: false, reason: 'environment_incomplete' };
  if (env.TMUX_PANE !== paneId) return { ok: false, reason: 'environment_other_pane' };
  return { ok: true, env, omitted };
}

/**
 * Removes the launcher file and its directory. It runs with the node binary of this process, because a system may have no
 * /bin/rm or /bin/rmdir (NixOS has neither in the standard paths).
 */
const REMOVE_SCRIPT = 'const fs = require("node:fs"); fs.unlinkSync(process.argv[1]); fs.rmdirSync(process.argv[2]);';

/**
 * Writes the launcher for `program args` in `cwd` with `env`. The script removes itself and its directory, changes to
 * `cwd`, exports every variable `sh` can export, and execs the program. Names `sh` cannot export are left out: passing
 * them as `env NAME=value` in the exec line would show the name and value in the process list while `env` runs.
 * Callers start it with `argv` and call `remove()` if the launch never happens.
 */
export function writeRestartLauncher(input: {
  env: Record<string, string>;
  cwd: string;
  program: string;
  args: string[];
}): RestartLauncher {
  const dir = mkdtempSync(join(resolve(tmpdir()), 'omc-restart-'));
  const path = join(dir, 'restart.sh');
  const lines = [
    `${shellQuote(process.execPath)} -e ${shellQuote(REMOVE_SCRIPT)} ${shellQuote(path)} ${shellQuote(dir)}`,
    `cd -- ${shellQuote(resolve(input.cwd))} || exit 1`,
  ];
  for (const [name, value] of Object.entries(input.env)) {
    if (!isExportable(name)) continue;
    lines.push(`export ${name}=${shellQuote(value)}`);
  }
  lines.push(`exec ${[input.program, ...input.args].map(shellQuote).join(' ')}`);
  try {
    writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error: unknown) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    path,
    argv: ['/usr/bin/env', '-i', '/bin/sh', path],
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Written in place of a `--settings` JSON value, which may hold a token. The person running the command fills it in. */
const SETTINGS_PLACEHOLDER = '<your --settings JSON>';

/**
 * The flags for the manual command. A `--settings` value that starts with `{` is replaced by the placeholder, in both
 * forms.
 */
function manualFlags(flags: string[]): string[] {
  const words: string[] = [];
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    const next = flags[index + 1];
    if (flag === '--settings' && next !== undefined && next.startsWith('{')) {
      words.push(flag, SETTINGS_PLACEHOLDER);
      index += 1;
    } else if (flag.startsWith('--settings=') && flag.slice('--settings='.length).startsWith('{')) {
      words.push(`--settings=${SETTINGS_PLACEHOLDER}`);
    } else {
      words.push(flag);
    }
  }
  return words;
}

/**
 * The command a person runs by hand to resume the conversation in `cwd`. It writes out the CLAUDE_CONFIG_DIR path, and
 * replaces the `--settings` JSON with a placeholder. The flags passed to the restart itself are not changed.
 */
export function manualResumeCommand(input: {
  cwd: string;
  configDir: string | null;
  flags: string[];
  sessionId: string;
}): string {
  const words = [`cd ${shellQuote(input.cwd)} &&`];
  if (input.configDir) words.push(`CLAUDE_CONFIG_DIR=${shellQuote(input.configDir)}`);
  words.push('claude', ...manualFlags(input.flags).map(shellQuote), '--resume', shellQuote(input.sessionId));
  return words.join(' ');
}
