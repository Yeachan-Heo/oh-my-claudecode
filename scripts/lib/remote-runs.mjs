/* global process */
// Shared state of the remote task runner on the host that runs the tasks: the config root, the trusted workspaces,
// the permission ceiling and the run slots of each grant. scripts/remote-serve.mjs and `omc remote` both use it.
// The files live in the OMC config root: OMC_HOME when it is set, otherwise ~/.omc.

import { mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, join, relative, sep } from 'path';

/** Run slots per grant. A run holds one slot until it settles. */
export const REMOTE_SLOT_LIMIT = 16;
export const GRANT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Permission modes, least permissive first. A request above the ceiling is lowered to it. */
const PERMISSION_RANK = { plan: 0, default: 1, acceptEdits: 2, bypassPermissions: 3 };
export const PERMISSION_MODES = Object.keys(PERMISSION_RANK);

/** A failure with the code the remote caller sees, for example workspace_not_trusted or grant_limit. */
export class RemoteError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function remoteRoot() {
  const explicit = process.env.OMC_HOME?.trim();
  return explicit ? explicit : join(homedir(), '.omc');
}

function readJsonFile(path, fallback, code) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    if (error instanceof SyntaxError) throw new RemoteError(code, `${path} is not valid JSON`);
    throw error;
  }
}

/** The permission mode a run gets: the requested mode, lowered to the ceiling when the ceiling ranks lower. */
export function permissionAtMost(requested, ceiling) {
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[ceiling] ? requested : ceiling;
}

/** The ceiling of this host. A missing file means `default`. An unknown mode is an error, never a wider default. */
export function readCeiling() {
  const data = readJsonFile(join(remoteRoot(), 'remote-ceiling.json'), { permission_mode: 'default' }, 'ceiling_invalid');
  const mode = data?.permission_mode;
  if (!Object.hasOwn(PERMISSION_RANK, mode)) {
    throw new RemoteError(
      'ceiling_invalid',
      'remote-ceiling.json needs a permission_mode of plan, default, acceptEdits or bypassPermissions',
    );
  }
  return mode;
}

/** Whether `path` is `root` or lies inside it. Both paths are real paths. */
export function isInside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The real paths of the trusted workspaces. A listed path that does not exist is skipped. */
function trustedRoots() {
  const list = readJsonFile(join(remoteRoot(), 'remote-workspaces.json'), [], 'workspaces_invalid');
  if (!Array.isArray(list) || !list.every((item) => typeof item === 'string' && isAbsolute(item))) {
    throw new RemoteError('workspaces_invalid', 'remote-workspaces.json must be a JSON array of absolute paths');
  }
  return list.flatMap((item) => {
    try {
      return [realpathSync(item)];
    } catch {
      return [];
    }
  });
}

/** Whether the workspace is on the trusted list, or inside a listed workspace, after symlinks are resolved. */
export function isTrustedWorkspace(workspace) {
  let real;
  try {
    real = realpathSync(workspace);
  } catch {
    return false;
  }
  return trustedRoots().some((root) => isInside(root, real));
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function runsDir(grant) {
  return join(remoteRoot(), 'remote-runs', grant);
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function removeQuietly(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

/** The record of a slot file: null when there is none, { pending: true } while another run is writing it. */
function readSlot(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) return { pending: true };
    throw error;
  }
}

function slotHeld(record) {
  if (record === null) return false;
  return record.pending === true || pidAlive(record.pid);
}

function heldSlots(grant) {
  const dir = runsDir(grant);
  return safeReaddir(dir).filter((file) => /^slot-\d+\.json$/.test(file) && slotHeld(readSlot(join(dir, file)))).length;
}

/** The slots of the grant that no live run holds. */
export function freeSlots(grant) {
  return REMOTE_SLOT_LIMIT - heldSlots(grant);
}

/**
 * Takes the first free slot of the grant and writes `record` into it. Returns the slot path, or undefined when every
 * slot is held by a live run. A slot whose run has died is taken over.
 */
export function acquireSlot(grant, record) {
  const dir = runsDir(grant);
  mkdirSync(dir, { recursive: true });
  for (let index = 0; index < REMOTE_SLOT_LIMIT; index += 1) {
    const path = join(dir, `slot-${index}.json`);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        writeFileSync(path, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
        return path;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (slotHeld(readSlot(path))) break;
        removeQuietly(path);
      }
    }
  }
  return undefined;
}

export function releaseSlot(path) {
  if (path !== undefined) removeQuietly(path);
}

/** The live runs of one grant, or of every grant when `grant` is undefined. Runs that are still starting are left out. */
export function listLiveRuns(grant) {
  const grants = grant === undefined ? safeReaddir(join(remoteRoot(), 'remote-runs')).filter((name) => GRANT_PATTERN.test(name)) : [grant];
  const runs = [];
  for (const name of grants) {
    const dir = runsDir(name);
    for (const file of safeReaddir(dir)) {
      if (!/^slot-\d+\.json$/.test(file)) continue;
      const record = readSlot(join(dir, file));
      if (record !== null && record.pending !== true && pidAlive(record.pid)) runs.push({ grant: name, ...record });
    }
  }
  return runs;
}

/** Stops the live runs of a grant: a SIGTERM to each run's remote runner, which stops its claude process. */
export function revokeGrant(grant) {
  let stopped = 0;
  for (const run of listLiveRuns(grant)) {
    try {
      process.kill(run.pid, 'SIGTERM');
      stopped += 1;
    } catch {
      // The run ended while the list was read.
    }
  }
  return stopped;
}
