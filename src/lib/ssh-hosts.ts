/**
 * The ssh host registry: the named hosts that the ssh_exec tool may connect to.
 *
 * Two files hold the entries: the user file in the OMC config root and the project file in the project's OMC state root.
 * Every entry is validated on each read, not only when it is added, because a project file can come from another
 * repository. A registry file must be a regular file of bounded size. When both files name the same host, the user entry
 * wins and the project entry is skipped.
 */

import { closeSync, fstatSync, lstatSync, readSync, realpathSync, type Stats, statSync, unwatchFile, watchFile } from 'fs';
import { isIPv6 } from 'net';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import { openRegularFile } from '../../scripts/lib/regular-file.mjs';
import { getGlobalOmcConfigRoot } from '../utils/paths.js';
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import {
  findWorkspaceRoot,
  getGitTopLevel,
  isSensitiveStateLocation,
  probeGitTopLevel,
  resolveOmcPath,
  validateWorkingDirectory,
} from './worktree-paths.js';

// A registry file is small; reading stops after MAX_REGISTRY_BYTES + 1 bytes.
export const MAX_REGISTRY_BYTES = 64 * 1024;
const WATCH_INTERVAL_MS = 2000;

const NAME_MESSAGE = 'name must be 1 to 64 characters: letters, digits, "_" or "-"';
const ADDRESS_MESSAGE =
  'host must be 1 to 253 characters: letters, digits, ".", ":", "[", "]" or "-", and not start with "-"';
const USER_MESSAGE = 'user has the same form as host';
const PORT_MESSAGE = 'port must be an integer from 1 to 65535';
const KEY_MESSAGE = 'key must be an absolute path to an existing file';
const ROOT_MESSAGE = 'root must be an absolute path of at most 4096 characters, without a NUL character';

export type SshHostScope = 'user' | 'project';

export function isSshHostScope(value: unknown): value is SshHostScope {
  return value === 'user' || value === 'project';
}

const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ADDRESS_PATTERN = /^[A-Za-z0-9._:\[\]-]{1,253}$/;
const ENTRY_MESSAGE = 'the entry is not an object';
const KEY_CHARACTERS_MESSAGE = 'key path must not contain "$" or "%"';

function isAddress(value: unknown): value is string {
  return typeof value === 'string' && ADDRESS_PATTERN.test(value) && !value.startsWith('-');
}

function isPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function isRootPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && value.startsWith('/') && !value.includes('\0');
}

/** A registry entry is a plain object: not an array, and not a Date, Map, Set or promise. */
function isEntryObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (value instanceof Date || value instanceof Map || value instanceof Set) return false;
  const thenable = value as { then?: unknown; catch?: unknown };
  return !(typeof thenable.then === 'function' && typeof thenable.catch === 'function');
}

/** A registry entry as written in a registry file. */
export interface SshHostEntry {
  name: string;
  host: string;
  user?: string;
  port?: number;
  key?: string;
  // Absolute remote directory the file tools work in. The path is canonical: the add command resolves it on the host.
  root?: string;
}

/** A valid entry together with the registry file it came from. */
export interface SshHost extends SshHostEntry {
  scope: SshHostScope;
}

export type SshEntryCheck = { ok: true; entry: SshHostEntry } | { ok: false; reason: string };

function isKeyFile(value: string): boolean {
  try {
    return statSync(value).isFile();
  } catch {
    return false;
  }
}

/** Checks one raw registry entry. A valid entry comes back with only the known fields. */
export function validateSshHostEntry(value: unknown): SshEntryCheck {
  if (!isEntryObject(value)) return { ok: false, reason: ENTRY_MESSAGE };
  const { name, host } = value;
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) return { ok: false, reason: NAME_MESSAGE };
  if (!isAddress(host)) return { ok: false, reason: ADDRESS_MESSAGE };
  const entry: SshHostEntry = { name, host };
  if (value.user !== undefined) {
    if (!isAddress(value.user)) return { ok: false, reason: USER_MESSAGE };
    entry.user = value.user;
  }
  if (value.port !== undefined) {
    if (!isPort(value.port)) return { ok: false, reason: PORT_MESSAGE };
    entry.port = value.port;
  }
  if (value.key !== undefined) {
    const key = value.key;
    if (typeof key !== 'string' || !isAbsolute(key) || !isKeyFile(key)) return { ok: false, reason: KEY_MESSAGE };
    if (/[$%]/.test(key)) return { ok: false, reason: KEY_CHARACTERS_MESSAGE };
    entry.key = key;
  }
  if (value.root !== undefined) {
    if (!isRootPath(value.root)) return { ok: false, reason: ROOT_MESSAGE };
    entry.root = value.root;
  }
  return { ok: true, entry };
}

/** Bracketed IPv6 literals are accepted in the registry, but ssh and ssh-keyscan expect the bare address. */
export function bareSshHost(host: string): string {
  if (!host.startsWith('[') || !host.endsWith(']')) return host;
  const inner = host.slice(1, -1);
  return isIPv6(inner) ? inner : host;
}

/**
 * The ssh arguments that name a host: connection options, then "--" and the target. The caller appends the command.
 * `knownHostsFile` replaces the user's known_hosts for this call only.
 */
export function sshTargetArgs(entry: SshHostEntry, knownHostsFile?: string): string[] {
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes'];
  // ssh splits an option value at spaces unless it is quoted; inside the quotes a backslash and a quote are escaped.
  if (knownHostsFile !== undefined) args.push('-o', `UserKnownHostsFile="${knownHostsFile.replace(/[\\"]/g, '\\$&')}"`);
  if (entry.port !== undefined) args.push('-p', String(entry.port));
  if (entry.key !== undefined) args.push('-i', entry.key);
  const host = bareSshHost(entry.host);
  args.push('--', entry.user !== undefined ? `${entry.user}@${host}` : host);
  return args;
}

export function userSshHostsPath(): string {
  return join(getGlobalOmcConfigRoot(), 'ssh-hosts.json');
}

/** Resolves symlinks in the existing prefix of a path without requiring the leaf to exist. */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  let current = absolute;
  const suffix: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return suffix.length === 0 ? real : join(real, ...suffix.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      suffix.push(basename(current));
      current = parent;
    }
  }
}

function sameCanonicalPath(left: string, right: string): boolean {
  const leftCanonical = canonicalPath(left);
  const rightCanonical = canonicalPath(right);
  if (process.platform === 'win32') {
    return leftCanonical.toLowerCase() === rightCanonical.toLowerCase();
  }
  return leftCanonical === rightCanonical;
}

/**
 * The project registry file, in the state root of the trusted project (the same gate as the other OMC state files).
 * Throws when there is no trusted project root.
 */
export function projectSshHostsPath(workingDirectory?: string): string {
  // Git is spawned by bare name below; harden the Windows lookup before any registry discovery can start it.
  hardenWindowsExeSearch();
  if (workingDirectory !== undefined) {
    const resolved = resolve(workingDirectory);
    const probe = probeGitTopLevel(resolved);
    if (probe.status === 'ok') return resolveOmcPath('ssh-hosts.json', probe.root);
    if (probe.status === 'not_a_repository') return resolveOmcPath('ssh-hosts.json', resolved);
    const detail = probe.status === 'git_missing' ? 'git executable not found' : probe.detail;
    throw new Error(`workingDirectory '${workingDirectory}' git probe failed (${detail}) and was not used.`);
  }
  const projectRoot = validateWorkingDirectory();
  const workspaceRoot = findWorkspaceRoot(projectRoot);
  const hasProjectAnchor =
    getGitTopLevel(projectRoot) !== null || (workspaceRoot !== null && !isSensitiveStateLocation(workspaceRoot));
  if (!hasProjectAnchor) {
    throw new Error('no trusted project root: the working directory is not a repository or workspace');
  }
  const path = resolveOmcPath('ssh-hosts.json', projectRoot);
  if (sameCanonicalPath(path, userSshHostsPath())) {
    throw new Error('the project ssh host registry resolves to the user registry');
  }
  return path;
}

function projectSshHostsPathOrWarn(workingDirectory?: string): string | undefined {
  try {
    return projectSshHostsPath(workingDirectory);
  } catch (error) {
    console.error(`ssh host registry (project) skipped: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/**
 * The text of a registry file that is a regular file no larger than MAX_REGISTRY_BYTES. Fails as openRegularFile does.
 * At most MAX_REGISTRY_BYTES + 1 bytes are read, so a pseudo-file whose reported size is zero is still bounded.
 */
function readRegistryText(path: string): string {
  const fd = openRegularFile(path);
  try {
    if (fstatSync(fd).size > MAX_REGISTRY_BYTES) throw new Error(`the file is larger than ${MAX_REGISTRY_BYTES} bytes`);
    const buffer = Buffer.alloc(MAX_REGISTRY_BYTES + 1);
    let total = 0;
    while (total <= MAX_REGISTRY_BYTES) {
      let bytesRead: number;
      try {
        bytesRead = readSync(fd, buffer, total, buffer.length - total, null);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EINTR') continue;
        throw error;
      }
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > MAX_REGISTRY_BYTES) throw new Error(`the file is larger than ${MAX_REGISTRY_BYTES} bytes`);
    return buffer.subarray(0, total).toString('utf8');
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

/**
 * Polls both registry files and notifies the listeners when one of them changes. The watcher does not keep the process
 * alive. Returns the function that stops watching.
 */
export function watchSshHostFiles(): () => void {
  const paths = [userSshHostsPath()];
  const projectPath = projectSshHostsPathOrWarn();
  if (projectPath !== undefined) paths.push(projectPath);
  const watches = paths.map((path) => {
    const listener = (curr: Stats, prev: Stats): void => {
      if (
        curr.mtimeMs !== prev.mtimeMs ||
        curr.ctimeMs !== prev.ctimeMs ||
        curr.ino !== prev.ino ||
        curr.size !== prev.size
      ) {
        notifySshHostsChanged();
      }
    };
    watchFile(path, { interval: WATCH_INTERVAL_MS, persistent: false }, listener);
    return { path, listener };
  });
  return () => {
    for (const { path, listener } of watches) unwatchFile(path, listener);
  };
}
