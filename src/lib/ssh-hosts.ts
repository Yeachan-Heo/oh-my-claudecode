/**
 * The ssh host registry: the named hosts that the ssh_exec tool may connect to.
 *
 * Two files hold the entries: the user file in the OMC config root and the project file in the project's OMC state root.
 * Every entry is validated on each read, not only when it is added, because a project file can come from another
 * repository. A registry file must be a regular file of bounded size. When both files name the same host, the user entry
 * wins and the project entry is skipped.
 */

import { closeSync, fstatSync, readFileSync, realpathSync, statSync } from 'fs';
import { isIPv6 } from 'net';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import { z } from 'zod';
import { openRegularFile } from '../../scripts/lib/regular-file.mjs';
import { getGlobalOmcConfigRoot } from '../utils/paths.js';
import {
  findWorkspaceRoot,
  getGitTopLevel,
  isSensitiveStateLocation,
  resolveOmcPath,
  validateWorkingDirectory,
} from './worktree-paths.js';

// A registry file is small; a larger one is refused before it is read or written.
export const MAX_REGISTRY_BYTES = 65_536;

export const sshHostScopeSchema = z.enum(['user', 'project']);
export type SshHostScope = z.infer<typeof sshHostScopeSchema>;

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
const NOT_OBJECT_REASON = 'the entry is not an object';
const NAME_REASON = 'name must be 1 to 64 characters: letters, digits, "_" or "-"';
const HOST_REASON = 'host must be 1 to 253 characters: letters, digits, ".", ":", "[", "]" or "-", and not start with "-"';
const USER_REASON = 'user has the same form as host';
const PORT_REASON = 'port must be an integer from 1 to 65535';
const KEY_REASON = 'key must be an absolute path to an existing file';

function isKeyFile(value: string): boolean {
  if (!isAbsolute(value)) return false;
  try {
    return statSync(value).isFile();
  } catch {
    return false;
  }
}

const address = (reason: string): z.ZodEffects<z.ZodString, string, string> =>
  z.string({ required_error: reason, invalid_type_error: reason })
    .regex(ADDRESS_PATTERN, reason)
    .refine((value) => !value.startsWith('-'), reason);

const sshHostEntrySchema = z.object(
  {
    name: z.string({ required_error: NAME_REASON, invalid_type_error: NAME_REASON }).regex(NAME_PATTERN, NAME_REASON),
    host: address(HOST_REASON),
    user: address(USER_REASON).optional(),
    port: z
      .number({ required_error: PORT_REASON, invalid_type_error: PORT_REASON })
      .int(PORT_REASON)
      .min(1, PORT_REASON)
      .max(65_535, PORT_REASON)
      .optional(),
    key: z
      .string({ required_error: KEY_REASON, invalid_type_error: KEY_REASON })
      .refine(isKeyFile, KEY_REASON)
      .optional(),
  },
  { invalid_type_error: NOT_OBJECT_REASON },
);

const sshHostRegistrySchema = z.array(z.unknown());

/** Checks one raw registry entry. A valid entry comes back with only the known fields. */
export function validateSshHostEntry(value: unknown): SshEntryCheck {
  const parsed = sshHostEntrySchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, reason: parsed.error.issues[0]?.message ?? NOT_OBJECT_REASON };
  }
  return { ok: true, entry: parsed.data };
}

/** Bracketed IPv6 literals are accepted in the registry, but ssh and ssh-keyscan expect the bare address. */
export function bareSshHost(host: string): string {
  if (!host.startsWith('[') || !host.endsWith(']')) return host;
  const inner = host.slice(1, -1);
  return isIPv6(inner) ? inner : host;
}

/** The ssh arguments that name a host: connection options, then "--" and the target. The caller appends the command. */
export function sshTargetArgs(entry: SshHostEntry): string[] {
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes'];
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
export function projectSshHostsPath(): string {
  const root = validateWorkingDirectory();
  const workspaceAnchor = findWorkspaceRoot(root);
  const hasWorkspaceAnchor = workspaceAnchor !== null && !isSensitiveStateLocation(workspaceAnchor);
  if (!process.env.OMC_STATE_DIR?.trim() && !hasWorkspaceAnchor && getGitTopLevel(root) === null) {
    throw new Error('no project root: not in a git repository or workspace');
  }
  const path = resolveOmcPath('ssh-hosts.json', root);
  if (sameCanonicalPath(path, userSshHostsPath())) {
    throw new Error('the project ssh host registry resolves to the user registry');
  }
  return path;
}

function projectSshHostsPathOrWarn(): string | undefined {
  try {
    return projectSshHostsPath();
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
    if (code === 'ENOENT') return [];
    if (code === 'ENOTREG') throw new Error('the file is not a regular file');
    throw error;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    throw new Error('the file is not valid JSON');
  }
  const parsed = sshHostRegistrySchema.safeParse(decoded);
  if (!parsed.success) throw new Error('the file must contain a JSON array');
  return parsed.data;
}

function addFileHosts(hosts: Map<string, SshHost>, scope: SshHostScope, path: string): void {
  let entries: unknown[];
  try {
    entries = readSshHostFileEntries(path);
  } catch (error) {
    console.error(
      `ssh host registry (${scope}) is ignored: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  entries.forEach((raw, index) => {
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
}

/** Every valid host: the user registry first, then the project registry without the names the user registry holds. */
export function loadSshHosts(): SshHost[] {
  const hosts = new Map<string, SshHost>();
  addFileHosts(hosts, 'user', userSshHostsPath());
  const projectPath = projectSshHostsPathOrWarn();
  if (projectPath !== undefined) addFileHosts(hosts, 'project', projectPath);
  return [...hosts.values()];
}
