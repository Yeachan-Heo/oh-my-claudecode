// Registry of the child processes OMC starts. With OMC_PROCESS_REGISTRY=1, registerOwned writes one 0600 record per process under
// the global state dir; listOwned reads the records whatever the switch says. A record keeps the pid and its start identity, the strict
// start identity (with the boot id on Linux and the microsecond start on macOS), the same for the process that registered it, the boot id,
// the PID namespace it was written in, the kind, the group flag, the optional deadline and the time.
// It keeps no command line, prompt or environment. Nothing here ends a process: listOwned reads and classifies, and the group probe sends signal 0 only.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { processStartIdentity } from './state-lock.mjs';

const REGISTRY_DIR = 'processes';
const RECORD_VERSION = 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A record of another PID namespace, or one written before the namespace field, is removed at a registration once it is this old.
const FOREIGN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// The PID namespace of this process (Linux: the link /proc/self/ns/pid, such as "pid:[4026531836]"), or null where there is none or it is
// unreadable. A pid names a process only in the namespace it was read in: a container sharing this state dir may hold the same number for
// another process, so only a record of the same namespace may be swept for its absence.
const PID_NAMESPACE = currentPidNamespace();

function currentPidNamespace() {
  if (process.platform !== 'linux') return null;
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return null;
  }
}

// Recording is on only with OMC_PROCESS_REGISTRY=1, on every platform.
export function processRegistryEnabled(env = process.env) {
  return env.OMC_PROCESS_REGISTRY === '1';
}

const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';

// The boot id of this Linux kernel, or null where there is none or it is unreadable. A start tick is only unique within one boot.
function readBootId() {
  if (process.platform !== 'linux') return null;
  try {
    const bootId = readFileSync(BOOT_ID_PATH, 'utf8').trim();
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bootId) ? bootId : null;
  } catch {
    return null;
  }
}

// The start identity that stays unique across reboots and PID reuse: Linux "linux:<boot_id>:<ticks>", macOS "darwin:<seconds>:<microseconds>"
// read from kern.proc.pid (a zero microsecond part is indistinguishable from a second-resolution reading, so it reads as null). Windows and
// other platforms have none here, so null. Null also when the identity cannot be read in time.
export function strictStartIdentity(pid) {
  if (!isPid(pid)) return null;
  if (process.platform === 'linux') {
    const ticks = processStartIdentity(pid);
    const bootId = readBootId();
    return typeof ticks === 'string' && /^[1-9]\d*$/.test(ticks) && bootId !== null ? `linux:${bootId}:${ticks}` : null;
  }
  if (process.platform === 'darwin') {
    let result;
    try {
      result = spawnSync('/usr/sbin/sysctl', ['-b', `kern.proc.pid.${pid}`], {
        timeout: 1000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return null;
    }
    if (result.status !== 0 || !Buffer.isBuffer(result.stdout) || result.stdout.length < 16) return null;
    // kinfo_proc begins with extern_proc, whose p_starttime is a timeval: seconds at bytes 0-7, microseconds at bytes 8-15, little-endian.
    const seconds = result.stdout.readBigUInt64LE(0);
    const microseconds = result.stdout.readBigUInt64LE(8);
    if (seconds === 0n || microseconds === 0n || microseconds >= 1_000_000n) return null;
    return `darwin:${seconds}:${microseconds}`;
  }
  return null;
}

// The start identity of this process does not change, so a readable one is kept.
let ownStartCache = null;

function ownProcessStart() {
  if (ownStartCache === null) {
    const start = processStartIdentity(process.pid);
    if (typeof start === 'string' && start !== 'absent') ownStartCache = start;
    return start;
  }
  return ownStartCache;
}

function isPid(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isTextOrNull(value) {
  return value === null || (typeof value === 'string' && value !== '');
}

// The record's shape. Its createdAt is checked by hasDate, not here: sweepGone still judges a record of another namespace by its file time.
// The fields added after version 1 was first written are absent from older records: they read as null, and the record stays visible.
function readRecord(path) {
  let value;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (
    value?.version !== RECORD_VERSION || !isPid(value.pid) || value.pid === 1 || !isPid(value.parentPid) ||
    !isTextOrNull(value.processStart) || !isTextOrNull(value.parentStart) || !isTextOrNull(value.pidNamespace ?? null) ||
    !isTextOrNull(value.strictStart ?? null) || !isTextOrNull(value.parentStrictStart ?? null) ||
    !isTextOrNull(value.bootId ?? null) || !isTextOrNull(value.deadlineAt ?? null) ||
    typeof value.kind !== 'string' || typeof value.group !== 'boolean'
  ) return null;
  return value;
}

function hasDate(record) {
  return typeof record.createdAt === 'string' && Number.isFinite(Date.parse(record.createdAt));
}

// Whether a record was written in another PID namespace, or before the field existed (the field is absent).
// A missing field is foreign even where this process has no namespace (null on platforms other than Linux).
function foreignNamespace(record) {
  return !('pidNamespace' in record) || record.pidNamespace !== PID_NAMESPACE;
}

// Whether a pid is held by some process, probed with signal 0: ESRCH means none, EPERM means one that another user owns.
function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

// Whether a process no longer runs: it is gone, or on Linux a dead (X) process or a zombie (Z) with no thread left. A zombie whose leader
// thread ended while another thread still runs (num_threads above 1) has not ended. The registry, the browser launcher and
// `omc doctor processes` use this one definition.
export function processEnded(pid) {
  if (!pidExists(pid)) return true;
  if (process.platform !== 'linux') return false;
  try {
    // The command name may contain ') '; the fields follow the last ')'. State is index 0, num_threads (field 20) is index 17.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'X') return true;
    return fields[0] === 'Z' && !(Number(fields[17]) > 1);
  } catch {
    // An unreadable stat is not proof of an end: the pid has ended only if it no longer answers signal 0.
    return !pidExists(pid);
  }
}

// Whether a process group still has a member, probed with signal 0. Windows has no such groups here, so the probe is never made there.
// On Linux a successful probe is checked against /proc: a group whose members are all zombies (or dead) without live threads has ended and reads as not alive.
// A group that /proc does not show at all keeps the probe's answer: alive.
export function groupAlive(pid) {
  if (process.platform === 'win32') return false;
  try {
    process.kill(-pid, 0);
  } catch (error) {
    return error?.code === 'EPERM';
  }
  return process.platform !== 'linux' || procGroupHasLiveMember(pid);
}

// Reads /proc for the members of a group (process group id = pid). True when a member is not a zombie (Z) or dead (X), when a zombie
// member still has threads (num_threads above 1: its leader ended, the other threads run), and also when no member is found at all: the
// probe succeeded, so the table may simply not show the group. False only when at least one member is found and every member is Z or X
// without threads. A process that ends during the scan (ENOENT or ESRCH) is not a member; any other read error means
// the group counts as alive, and so does an unreadable /proc.
function procGroupHasLiveMember(pid) {
  let names;
  try {
    names = readdirSync('/proc');
  } catch {
    return true;
  }
  let members = 0;
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat;
    try {
      stat = readFileSync(`/proc/${name}/stat`, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ESRCH') continue;
      return true;
    }
    // Fields after the command name: state (field 3), parent pid, process group (field 5), ..., num_threads (field 20, index 17 here).
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const [state, , group] = fields;
    if (group !== String(pid)) continue;
    members += 1;
    if (state !== 'Z' && state !== 'X') return true;
    if (state === 'Z' && Number(fields[17]) > 1) return true;
  }
  return members === 0;
}

// running: the process and the one that registered it are alive. orphan: the process lives on, its registering process is gone,
// or its group leader has ended while another member of its group lives on. gone: the pid no longer holds that process: it ended,
// another process has the pid (the start time, boot id or strict start identity differs), or a group leader ended and no member of its
// group is left. unknown: an identity cannot be read now or was not recorded, or the record was written in another PID namespace
// (or before the namespace field), so neither is confirmed here.
// Limit: a group record reads as orphan on the group of its pid, not on its own group. When another group leader took that pid, ended,
// and its group still has members, the record may read as orphan although its own group has none.
function classify(record) {
  if (foreignNamespace(record)) return 'unknown';
  const current = processStartIdentity(record.pid);
  if (current === 'absent') return endedState(record);
  if (current === null || record.processStart === null) return 'unknown';
  if (current !== record.processStart) return 'gone';
  // A record written before the boot id was added has none: it reads as null, as a Windows record does. The same pid and start tick under another boot is another process.
  const recordedBoot = record.bootId ?? null;
  if (recordedBoot !== null) {
    const bootId = readBootId();
    if (bootId === null) return 'unknown';
    if (bootId !== recordedBoot) return 'gone';
  }
  // The start time above has one-second resolution on macOS (ps lstart), so a pid reused within the same second passes it; the strict identity has microseconds.
  const strictStart = record.strictStart ?? null;
  if (strictStart !== null) {
    const strict = strictStartIdentity(record.pid);
    if (strict === null) return 'unknown';
    if (strict !== strictStart) return 'gone';
  }
  // A group leader that has ended (a zombie with no thread left) no longer runs: its group decides whether anything is left.
  if (record.group && processEnded(record.pid)) return endedState(record);
  const parent = processStartIdentity(record.parentPid);
  if (parent === 'absent') return 'orphan';
  if (parent === null || record.parentStart === null) return 'unknown';
  return parent === record.parentStart ? 'running' : 'orphan';
}

// A record whose leader has ended: its process group may still have members, which makes it an orphan; otherwise nothing is left.
function endedState(record) {
  return record.group && groupAlive(record.pid) ? 'orphan' : 'gone';
}

function registryDir() {
  return getGlobalOmcStatePath(REGISTRY_DIR);
}

// The identity of the registering process: the one given as parent, or this process. Null when it cannot be read.
function registeringIdentity(parent) {
  const pid = parent ? parent.pid : process.pid;
  if (!isPid(pid)) return null;
  const start = parent ? processStartIdentity(pid) : ownProcessStart();
  if (typeof start !== 'string' || start === 'absent') return null;
  return { pid, start, strict: strictStartIdentity(pid) };
}

function validDeadline(value) {
  return value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
}

/**
 * Records a child that was just spawned. Returns the registration to pass to unregisterOwned, or null when the switch is off, the
 * pid is not known, the process has already ended, the registering process (parent, or this process) cannot be read, the deadline
 * is not an ISO date string, or the record cannot be written. Never throws: a registry failure must not fail the caller.
 * Before writing, it removes the records written in this PID namespace whose pid no longer exists, and the records of other namespaces
 * older than 30 days (see sweepGone). No start identity of a saved record is read.
 */
export function registerOwned({ pid, kind, group, deadlineAt = null, parent = null }) {
  if (!processRegistryEnabled(process.env) || !isPid(pid) || !validDeadline(deadlineAt)) return null;
  try {
    const processStart = processStartIdentity(pid);
    if (processStart === 'absent') return null;
    const registering = registeringIdentity(parent);
    if (registering === null) return null;
    const record = {
      version: RECORD_VERSION,
      pid,
      processStart,
      strictStart: strictStartIdentity(pid),
      parentPid: registering.pid,
      parentStart: registering.start,
      parentStrictStart: registering.strict,
      bootId: readBootId(),
      pidNamespace: PID_NAMESPACE,
      kind: String(kind),
      group: group === true,
      deadlineAt,
      createdAt: new Date().toISOString(),
    };
    sweepGone();
    const id = randomUUID();
    const dir = registryDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${id}.json`), `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 });
    return { id, pid, group: record.group };
  } catch {
    return null;
  }
}

/**
 * Removes the record that registerOwned wrote for this registration, and no other. Best effort: a record that cannot be removed stays
 * and then reads as gone.
 */
export function unregisterOwned(registration) {
  if (!registration || !UUID.test(registration.id)) return;
  // A group whose leader has ended may still have members: its record stays, and then reads as orphan.
  if (registration.group && groupAlive(registration.pid)) return;
  removeRecord(registration.id);
}

function removeRecord(id) {
  try {
    unlinkSync(join(registryDir(), `${id}.json`));
  } catch {
    // Already removed, or not removable: nothing else to do.
  }
}

// A record of this PID namespace goes when its pid does not exist here and, for a group record, its group has no member left. A record of
// another namespace (or one written before the namespace field) goes only when it is older than FOREIGN_RETENTION_MS: its pid names another
// process there, so it is never judged by pid. Only the record file is removed; no process is signalled. Only signal 0 is sent and no start
// identity is read, so a registration costs no identity read per saved record. A record of this namespace whose pid another process holds is
// kept, and listOwned reads it as gone. An unreadable record is kept, and so is an own record without a valid createdAt.
function sweepGone() {
  let names;
  try {
    names = readdirSync(registryDir());
  } catch {
    return;
  }
  for (const name of names) {
    const id = name.endsWith('.json') ? name.slice(0, -'.json'.length) : '';
    if (!UUID.test(id)) continue;
    const path = join(registryDir(), name);
    const record = readRecord(path);
    if (!record) continue;
    if (foreignNamespace(record)) {
      if (isExpired(record, path)) removeRecord(id);
      continue;
    }
    if (!hasDate(record) || pidExists(record.pid)) continue;
    if (record.group && groupAlive(record.pid)) continue;
    removeRecord(id);
  }
}

// The age of a foreign record: its createdAt, or the file's mtime when createdAt is not a valid date.
function isExpired(record, path) {
  let written = hasDate(record) ? Date.parse(record.createdAt) : Number.NaN;
  if (!Number.isFinite(written)) {
    try {
      written = statSync(path).mtimeMs;
    } catch {
      return false;
    }
  }
  return Date.now() - written > FOREIGN_RETENTION_MS;
}

/**
 * Every record under the registry, whatever the switch says, each with its state (see classify). A record that cannot be read or
 * does not match the record format is skipped and named in notes.
 */
export function listOwned() {
  const processes = [];
  const notes = [];
  const dir = registryDir();
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error?.code !== 'ENOENT') notes.push(`process registry unreadable: ${error?.code ?? 'error'}`);
    return { processes, notes };
  }
  for (const name of names.sort()) {
    const id = name.endsWith('.json') ? name.slice(0, -'.json'.length) : '';
    const record = UUID.test(id) ? readRecord(join(dir, name)) : null;
    if (!record || !hasDate(record)) {
      notes.push(`skipped unreadable process record ${name}`);
      continue;
    }
    processes.push({
      id,
      pid: record.pid,
      parentPid: record.parentPid,
      kind: record.kind,
      group: record.group,
      createdAt: record.createdAt,
      strictStart: record.strictStart ?? null,
      parentStrictStart: record.parentStrictStart ?? null,
      deadlineAt: record.deadlineAt ?? null,
      state: classify(record),
    });
  }
  return { processes, notes };
}
