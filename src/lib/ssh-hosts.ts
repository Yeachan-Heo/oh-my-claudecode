/**
 * The ssh host registry: the named hosts that the ssh_exec tool may connect to.
 *
 * Two files hold the entries: the user file in the OMC config root and the project file in the project's OMC state root.
 * Every entry is validated on each read, not only when it is added, because a project file can come from another
 * repository. A registry file must be a regular file of bounded size. When both files name the same host, the user entry
 * wins and the project entry is skipped.
 */

import { closeSync, fstatSync, lstatSync, readFileSync, statSync } from 'fs';
import { isAbsolute, join, resolve } from 'path';
import { openRegularFile } from '../../scripts/lib/regular-file.mjs';
import { getGlobalOmcConfigRoot } from '../utils/paths.js';
import { probeGitTopLevel, resolveOmcPath, validateWorkingDirectory } from './worktree-paths.js';
import { hardenWindowsExeSearch } from '../utils/windows-search.js';

// A registry file is small; a larger one is refused before it is read.
const MAX_REGISTRY_BYTES = 64 * 1024;

export type SshHostScope = 'user' | 'project';

/** A registry entry as written in a registry file. */
export interface SshHostEntry {
  name: string;
  host: string;
  user?: string;
  port?: number;
  key?: string;
}

/** A valid entry together with the registry file it came from. */
export interface SshHost extends SshHostEntry {
  scope: SshHostScope;
}

export type SshEntryCheck = { ok: true; entry: SshHostEntry } | { ok: false; reason: string };

const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ADDRESS_PATTERN = /^[A-Za-z0-9._:\[\]-]{1,253}$/;

function isAddress(value: unknown): value is string {
  return typeof value === 'string' && ADDRESS_PATTERN.test(value) && !value.startsWith('-');
}

function isKeyFile(value: unknown): value is string {
  if (typeof value !== 'string' || !isAbsolute(value)) return false;
  try {
    return statSync(value).isFile();
  } catch {
    return false;
  }
}

/** Checks one raw registry entry. A valid entry comes back with only the known fields. */
export function validateSshHostEntry(value: unknown): SshEntryCheck {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'the entry is not an object' };
  }
  const { name, host, user, port, key } = value as Record<string, unknown>;
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
    return { ok: false, reason: 'name must be 1 to 64 characters: letters, digits, "_" or "-"' };
  }
  if (!isAddress(host)) {
    return {
      ok: false,
      reason: 'host must be 1 to 253 characters: letters, digits, ".", ":", "[", "]" or "-", and not start with "-"',
    };
  }
  const entry: SshHostEntry = { name, host };
  if (user !== undefined) {
    if (!isAddress(user)) return { ok: false, reason: 'user has the same form as host' };
    entry.user = user;
  }
  if (port !== undefined) {
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, reason: 'port must be an integer from 1 to 65535' };
    }
    entry.port = port;
  }
  if (key !== undefined) {
    if (!isKeyFile(key)) return { ok: false, reason: 'key must be an absolute path to an existing file' };
    entry.key = key;
  }
  return { ok: true, entry };
}

/** The ssh arguments that name a host: connection options, then "--" and the target. The caller appends the command. */
export function sshTargetArgs(entry: SshHostEntry): string[] {
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes'];
  if (entry.port !== undefined) args.push('-p', String(entry.port));
  if (entry.key !== undefined) args.push('-i', entry.key);
  // ssh takes an IPv6 destination without the brackets that mark it in host configuration syntax.
  const host = entry.host.startsWith('[') && entry.host.endsWith(']') ? entry.host.slice(1, -1) : entry.host;
  args.push('--', entry.user !== undefined ? `${entry.user}@${host}` : host);
  return args;
}

export function userSshHostsPath(): string {
  return join(getGlobalOmcConfigRoot(), 'ssh-hosts.json');
}

/**
 * The project registry file, in the state root of the trusted project (the same gate as the other OMC state files).
 * Throws when there is no trusted project root. A session that was created with its own working directory passes it
 * here, so its project registry is read from that project instead of the process working directory.
 */
export function projectSshHostsPath(workingDirectory?: string): string {
  // Git is spawned by bare name below; harden the Windows lookup before any registry discovery can start it.
  hardenWindowsExeSearch();
  if (workingDirectory === undefined) return resolveOmcPath('ssh-hosts.json', validateWorkingDirectory());
  const resolved = resolve(workingDirectory);
  const probe = probeGitTopLevel(resolved);
  if (probe.status === 'ok') return resolveOmcPath('ssh-hosts.json', probe.root);
  if (probe.status === 'not_a_repository') return resolveOmcPath('ssh-hosts.json', resolved);
  const detail = probe.status === 'git_missing' ? 'git executable not found' : probe.detail;
  throw new Error(`workingDirectory '${workingDirectory}' git probe failed (${detail}) and was not used.`);
}

function projectSshHostsPathOrWarn(workingDirectory?: string): string | undefined {
  try {
    return projectSshHostsPath(workingDirectory);
  } catch (error) {
    console.error(`ssh host registry (project) skipped: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** The text of a registry file that is a regular file no larger than MAX_REGISTRY_BYTES. Fails as openRegularFile does. */
function readRegistryText(path: string): string {
  const fd = openRegularFile(path);
  try {
    if (fstatSync(fd).size > MAX_REGISTRY_BYTES) throw new Error(`the file is larger than ${MAX_REGISTRY_BYTES} bytes`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * The raw entries of a registry file, or [] when the file does not exist. Throws with a fixed message when the file is
 * not a regular file, is too large, is not JSON or is not a JSON array. The message never quotes the file content.
 */
export function readSshHostFileEntries(path: string): unknown[] {
  let text: string;
  try {
    text = readRegistryText(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && !pathEntryExists(path)) return [];
    if (code === 'ENOTREG') throw new Error('the file is not a regular file');
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('the file is not valid JSON');
  }
  if (!Array.isArray(parsed)) throw new Error('the file must contain a JSON array');
  return parsed;
}

function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function rawEntryName(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { name } = value as Record<string, unknown>;
  return typeof name === 'string' && NAME_PATTERN.test(name) ? name : undefined;
}

function addFileHosts(
  hosts: Map<string, SshHost>,
  scope: SshHostScope,
  path: string,
  userNames: Set<string>,
): boolean {
  let entries: unknown[];
  try {
    entries = readSshHostFileEntries(path);
  } catch (error) {
    console.error(
      `ssh host registry (${scope}) is ignored: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
  entries.forEach((raw, index) => {
    const rawName = rawEntryName(raw);
    if (scope === 'user' && rawName !== undefined) userNames.add(rawName);
    if (scope === 'project' && rawName !== undefined && userNames.has(rawName)) {
      console.error(
        `ssh host registry (project) entry ${index + 1} skipped: "${rawName}" is already registered in the user registry`,
      );
      return;
    }
    const check = validateSshHostEntry(raw);
    if (!check.ok) {
      console.error(`ssh host registry (${scope}) entry ${index + 1} skipped: ${check.reason}`);
      return;
    }
    const existing = hosts.get(check.entry.name);
    if (existing) {
      console.error(
        `ssh host registry (${scope}) entry ${index + 1} skipped: "${check.entry.name}" is already registered in the ${existing.scope} registry`,
      );
      return;
    }
    hosts.set(check.entry.name, { ...check.entry, scope });
  });
  return true;
}

/** Every valid host: the user registry first, then the project registry without the names the user registry holds. */
export function loadSshHosts(workingDirectory?: string): SshHost[] {
  const hosts = new Map<string, SshHost>();
  const userNames = new Set<string>();
  if (!addFileHosts(hosts, 'user', userSshHostsPath(), userNames)) return [];
  const projectPath = projectSshHostsPathOrWarn(workingDirectory);
  if (projectPath !== undefined) addFileHosts(hosts, 'project', projectPath, userNames);
  return [...hosts.values()];
}

const changeListeners = new Set<() => void>();

/** Calls `listener` after a registry file or a host-info file changed. Returns the function that removes it. */
export function onSshHostsChanged(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

/** Calls every listener. A listener that throws is reported and does not stop the others or the caller. */
export function notifySshHostsChanged(): void {
  for (const listener of changeListeners) {
    try {
      listener();
    } catch (error) {
      console.error(`ssh host registry listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
