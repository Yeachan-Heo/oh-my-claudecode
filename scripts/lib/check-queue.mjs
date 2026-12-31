/**
 * A host-wide queue for check runs (full test suites and the like), so that several sessions do not run them all at once.
 *
 * Each waiting or holding run has a ticket file in the global state directory. Every change of the queue happens under one
 * state-file lock. A ticket is live while the process it names keeps the same start identity. A ticket whose identity cannot be
 * read, or whose process is in another PID namespace, is live only for UNKNOWN_LIFE_MS. Dead tickets are removed; no process is ever
 * signalled.
 *
 * Nothing calls acquireCheckSlot by default: it is used by the explicit queue command. OMC_CHECK_QUEUE=0 turns it off.
 */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { basename, join } from 'node:path';
import { atomicWriteFileSync, ensureDirSync } from './atomic-write.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { compareStartIdentity, processStartIdentity, recordedStartIdentity, withStateFileLockSync } from './state-lock.mjs';

const TICKET_VERSION = 1;
const DIR_NAME = 'check-queue';
const LOCK_NAME = 'queue';
const GIB = 2 ** 30;
const MAX_SLOTS = 64;
const POLL_MS = 2000;
const REPORT_MS = 15_000;
const UNKNOWN_LIFE_MS = 30 * 60 * 1000;
const MAX_ANCESTORS = 64;
const DEFAULT_MAX_WAIT_MS = 600_000;
// How long a busy or unwritable queue lock is retried before the command starts without a slot. The wait for a slot has its own budget.
const LOCK_WAIT_MS = 3000;
// A waiting run whose queue lock stays busy this long in a row gives up its ticket and starts without a slot.
const BROKEN_LOCK_MS = 30_000;

// A pid names a process only in the PID namespace it was read in, so a ticket from another namespace is not checked by pid.
const PID_NAMESPACE = currentPidNamespace();
let lastCreatedAt = 0;

// The queue lock is held by another process. A waiting run tries again rather than giving up.
class QueueBusyError extends Error {}

function currentPidNamespace() {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return null;
  }
}

/**
 * The number of slots: OMC_CHECK_QUEUE_SLOTS when it is an integer from 1 to 64; otherwise one slot per 4 cores and one per 4 GiB of
 * memory, whichever is less, and never less than 1.
 */
export function checkQueueSlots(env, cores, totalBytes) {
  const text = (env.OMC_CHECK_QUEUE_SLOTS ?? '').trim();
  if (/^\d+$/.test(text)) {
    const configured = Number(text);
    if (configured >= 1 && configured <= MAX_SLOTS) return configured;
  }
  return Math.max(1, Math.min(Math.floor(cores / 4), Math.floor(totalBytes / (4 * GIB))));
}

function currentSlots() {
  return checkQueueSlots(process.env, cpus().length, totalmem());
}

function queueDir() {
  return getGlobalOmcStatePath(DIR_NAME);
}

function ticketPath(dir, id) {
  return join(dir, `${id}.json`);
}

// Runs callback under the queue lock. Returns { acquired, value }; acquired is false when another process holds the lock.
function withQueueLock(callback) {
  const dir = queueDir();
  ensureDirSync(dir);
  return withStateFileLockSync(join(dir, LOCK_NAME), callback);
}

function ownIdentity() {
  return { pid: process.pid, start: recordedStartIdentity(process.pid) };
}

function isIdentity(value) {
  return value !== null && typeof value === 'object' && Number.isSafeInteger(value.pid) && value.pid > 0 &&
    (value.start === null || typeof value.start === 'string');
}

function isHolder(value) {
  return isIdentity(value) && (value.kind === 'process' || value.kind === 'tool');
}

// The parsed ticket, or null when the file is unreadable or does not have the shape of a ticket named by its file name.
function readTicket(path, name) {
  let value;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (value?.version !== TICKET_VERSION || `${value.id}.json` !== name || typeof value.label !== 'string') return null;
  if (typeof value.cwd !== 'string' || !isIdentity(value.owner) || !Number.isFinite(value.created_at)) return null;
  if (value.state === 'waiting') return value.holder === null ? value : null;
  if (value.state === 'holding') return isHolder(value.holder) && Number.isFinite(value.granted_at) ? value : null;
  return null;
}

// Whether a ticket still holds its place (or waits for one) at time `now`. Under the lock only.
function ticketLive(ticket, now) {
  const holding = ticket.state === 'holding';
  const bounded = now - (holding ? ticket.granted_at : ticket.created_at) < UNKNOWN_LIFE_MS;
  if (holding && ticket.holder.kind === 'tool') return bounded;
  if (ticket.pid_namespace !== PID_NAMESPACE) return bounded;
  const who = holding ? ticket.holder : ticket.owner;
  if (processStartIdentity(who.pid) === 'absent') return false;
  const verdict = compareStartIdentity(who.pid, who.start);
  if (verdict === 'same') return true;
  if (verdict === 'other') return false;
  return bounded;
}

// Every live ticket of the queue. Dead and unreadable ticket files are removed. Under the lock only.
function readLiveTickets(dir, now) {
  const live = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    const ticket = readTicket(path, name);
    if (ticket !== null && ticketLive(ticket, now)) live.push(ticket);
    else rmSync(path, { force: true });
  }
  return live;
}

function byQueueOrder(a, b) {
  return a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function byGrantOrder(a, b) {
  return a.granted_at - b.granted_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// Gives the free slots to the oldest waiting tickets and writes them. Under the lock only.
function grantLocked(dir, tickets, slots, now) {
  let free = slots - tickets.filter((t) => t.state === 'holding').length;
  const granted = new Map();
  for (const ticket of tickets.filter((t) => t.state === 'waiting').sort(byQueueOrder)) {
    if (free <= 0) break;
    free -= 1;
    const holding = {
      ...ticket,
      state: 'holding',
      holder: { kind: 'process', pid: ticket.owner.pid, start: ticket.owner.start },
      granted_at: now,
    };
    atomicWriteFileSync(ticketPath(dir, holding.id), `${JSON.stringify(holding, null, 2)}\n`);
    granted.set(holding.id, holding);
  }
  return tickets.map((t) => granted.get(t.id) ?? t);
}

function labelOf(command) {
  return basename(command[0]).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase() || 'command';
}

// The pids above this process, nearest first. Linux reads /proc; elsewhere ps is used.
function ancestorPids() {
  const pids = [];
  let pid = process.ppid;
  while (Number.isSafeInteger(pid) && pid > 1 && pids.length < MAX_ANCESTORS && !pids.includes(pid)) {
    pids.push(pid);
    pid = parentPidOf(pid);
  }
  return pids;
}

function parentPidOf(pid) {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch {
      return null;
    }
  }
  const ps = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
  return ps.status === 0 ? Number(ps.stdout.trim()) : null;
}

// True when a holding ticket belongs to a process above this one: a command started by a run that holds a slot does not wait for it.
function heldByAncestor() {
  const ancestors = ancestorPids();
  if (ancestors.length === 0) return false;
  const dir = queueDir();
  const locked = withQueueLock(() => readLiveTickets(dir, Date.now()).some((t) =>
    t.state === 'holding' && ancestors.includes(t.holder.pid) && compareStartIdentity(t.holder.pid, t.holder.start) === 'same'));
  if (!locked.acquired) throw new QueueBusyError('The check queue is busy.');
  return locked.value;
}

/** Adds a waiting ticket for this process to the queue and returns it. */
export function enqueueCheckTicket({ label, cwd }) {
  // Tickets of one process keep the order of their creation even within one millisecond.
  const createdAt = Math.max(Date.now(), lastCreatedAt + 1);
  lastCreatedAt = createdAt;
  const ticket = {
    version: TICKET_VERSION,
    id: randomUUID(),
    state: 'waiting',
    label,
    cwd,
    pid_namespace: PID_NAMESPACE,
    session_id: null,
    agent_id: null,
    tool_use_id: null,
    owner: ownIdentity(),
    holder: null,
    created_at: createdAt,
    granted_at: null,
  };
  const dir = queueDir();
  const locked = withQueueLock(() => {
    atomicWriteFileSync(ticketPath(dir, ticket.id), `${JSON.stringify(ticket, null, 2)}\n`);
  });
  if (!locked.acquired) throw new QueueBusyError('The check queue is busy.');
  return ticket;
}

// One step of the wait: grants free slots and reports where the ticket stands.
function queueStep(id, now) {
  const dir = queueDir();
  const slots = currentSlots();
  const locked = withQueueLock(() => {
    const tickets = grantLocked(dir, readLiveTickets(dir, now), slots, now);
    const mine = tickets.find((t) => t.id === id);
    if (!mine) return { status: 'lost' };
    if (mine.state === 'holding') return { status: 'granted' };
    const waiting = tickets.filter((t) => t.state === 'waiting').sort(byQueueOrder);
    return { status: 'queued', position: waiting.indexOf(mine) + 1, waiting: waiting.length, slots };
  });
  return locked.acquired ? locked.value : { status: 'busy' };
}

// Removes the ticket of this process. Best effort: a ticket left behind is swept once its process is gone.
function removeCheckTicket(ticket) {
  const dir = queueDir();
  try {
    const locked = withQueueLock(() => rmSync(ticketPath(dir, ticket.id), { force: true }));
    if (!locked.acquired) rmSync(ticketPath(dir, ticket.id), { force: true });
  } catch {
    // Leaves the ticket for the sweep, which removes it once its process is gone.
  }
}

function abortError() {
  const error = new Error('The wait for a check slot was aborted.');
  error.name = 'AbortError';
  return error;
}

// Runs attempt again every POLL_MS while it fails with a busy lock, until the deadline or the signal. Other errors are thrown at once.
async function retryWhileBusy(attempt, deadline, signal) {
  for (;;) {
    if (signal?.aborted) throw abortError();
    try {
      return attempt();
    } catch (error) {
      if (!(error instanceof QueueBusyError) || Date.now() >= deadline) throw error;
    }
    await sleep(Math.min(POLL_MS, deadline - Date.now()), signal);
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Waits until the ticket is granted a slot, or until maxWaitMs has passed. Resolves 'acquired' or 'timeout'. A ticket that is not
 * granted is removed on timeout and on abort; an abort rejects with an AbortError. Rejects with an Error when the queue lock stays busy
 * for BROKEN_LOCK_MS in a row; any other step resets that count.
 */
export async function waitForCheckSlot({ ticket, maxWaitMs, onWait, signal }) {
  const deadline = Date.now() + maxWaitMs;
  let reportedAt = null;
  let busySince = null;
  let acquired = false;
  try {
    for (;;) {
      if (signal?.aborted) throw abortError();
      const now = Date.now();
      const step = queueStep(ticket.id, now);
      busySince = step.status === 'busy' ? (busySince ?? now) : null;
      if (busySince !== null && now - busySince >= BROKEN_LOCK_MS) {
        throw new Error(`The check queue lock stayed busy for ${BROKEN_LOCK_MS / 1000} s.`);
      }
      if (step.status === 'granted') {
        acquired = true;
        return 'acquired';
      }
      if (step.status === 'lost') throw new Error('The check queue ticket was removed.');
      if (step.status === 'queued' && onWait && (reportedAt === null || now - reportedAt >= REPORT_MS)) {
        onWait({ position: step.position, waiting: step.waiting, slots: step.slots });
        reportedAt = now;
      }
      const left = deadline - Date.now();
      if (left <= 0) return 'timeout';
      await sleep(Math.min(POLL_MS, left), signal);
    }
  } finally {
    if (!acquired) removeCheckTicket(ticket);
  }
}

/**
 * Asks for a check slot for the command. Resolves 'acquired' with a release() that frees the slot, or 'bypassed' with the reason when
 * the command runs without a slot. Pass env to the command: a command with OMC_CHECK_QUEUE_HELD=1 runs without a slot of its own.
 */
export async function acquireCheckSlot({ command, cwd = process.cwd(), onWait, signal, maxWaitMs = DEFAULT_MAX_WAIT_MS }) {
  if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === 'string')) {
    throw new TypeError('command must be a non-empty argv array of strings');
  }
  const bypass = (reason) => ({ status: 'bypassed', reason, env: {}, release() {} });
  if (process.env.OMC_CHECK_QUEUE_HELD === '1') return bypass('held by this session');
  if ((process.env.CI ?? '') !== '') return bypass('CI');
  if (process.env.OMC_CHECK_QUEUE === '0') return bypass('disabled');
  if (process.platform === 'win32') return bypass('unsupported platform');
  try {
    const deadline = Date.now() + maxWaitMs;
    const lockDeadline = Math.min(deadline, Date.now() + LOCK_WAIT_MS);
    if (await retryWhileBusy(heldByAncestor, lockDeadline, signal)) return bypass('held by this session');
    const ticket = await retryWhileBusy(() => enqueueCheckTicket({ label: labelOf(command), cwd }), lockDeadline, signal);
    const outcome = await waitForCheckSlot({ ticket, maxWaitMs: deadline - Date.now(), onWait, signal });
    if (outcome === 'timeout') return bypass('wait limit reached');
    return {
      status: 'acquired',
      env: { OMC_CHECK_QUEUE_HELD: '1' },
      release() {
        removeCheckTicket(ticket);
      },
    };
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    return bypass(`error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The check slots and the tickets that hold them or wait for one, after the dead tickets are removed. */
export function listCheckTickets() {
  const dir = queueDir();
  const locked = withQueueLock(() => readLiveTickets(dir, Date.now()));
  if (!locked.acquired) throw new Error('The check queue is busy.');
  return {
    slots: currentSlots(),
    holding: locked.value.filter((t) => t.state === 'holding').sort(byGrantOrder),
    waiting: locked.value.filter((t) => t.state === 'waiting').sort(byQueueOrder),
  };
}
