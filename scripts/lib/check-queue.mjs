/**
 * A host-wide queue for check runs (full test suites and the like), so that several sessions do not run them all at once.
 *
 * Each waiting or holding run has a ticket file in the global state directory. Every change of the queue happens under one
 * state-file lock. A ticket is live while the process it names keeps the same start identity. A ticket whose identity cannot be
 * read, or whose process is in another PID namespace, is live only for UNKNOWN_LIFE_MS. Dead tickets are removed; no process is ever
 * signalled.
 *
 * acquireCheckSlot serves the explicit queue command. The tool tickets of Bash and Monitor calls (enqueueToolTicket and the functions
 * after it) serve the PreToolUse and PostToolUse hooks. OMC_CHECK_QUEUE=0 turns acquireCheckSlot off.
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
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
// A start time from ps etime is whole seconds, so a start up to this long before a grant still counts as after it.
const CLOCK_TOLERANCE_MS = 1000;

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

// Whether a ticket still holds its place (or waits for one) at time `now`. Under the lock only. A holding tool ticket ends after
// UNKNOWN_LIFE_MS, also when a background command holds it now. A tool holder also ends with its session.
function ticketLive(ticket, now) {
  const holding = ticket.state === 'holding';
  const bounded = now - (holding ? ticket.granted_at : ticket.created_at) < UNKNOWN_LIFE_MS;
  if (holding && ticket.tool_use_id !== null && !bounded) return false;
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

// The start of a process in ms, from ps etime. Null when ps cannot read it.
function processStartedAt(pid) {
  const ps = spawnSync('ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
  const seconds = ps.status === 0 ? elapsedSeconds(ps.stdout.trim()) : null;
  return seconds === null ? null : Date.now() - seconds * 1000;
}

// Whether a holding ticket holds a slot for a process above this one. A process holder is such a process. A tool holder is the session process
// of a Bash or Monitor call: the shell of that call is its child, starts after the grant, and its command line runs the call's command, so a
// command run by that shell is the call's own command and does not wait. A child that started before the grant, whose command line does not
// run the call's command (a parallel call of the same session), or whose command line cannot be read, belongs to another run and waits.
function holdsAbove(ticket, ancestors) {
  const index = ancestors.indexOf(ticket.holder.pid);
  if (index < 0 || compareStartIdentity(ticket.holder.pid, ticket.holder.start) !== 'same') return false;
  if (ticket.holder.kind === 'process') return true;
  // Index 0: the session process is this process's parent, so this process is the child of the call and its own command line is read.
  const child = index === 0 ? process.pid : ancestors[index - 1];
  const started = processStartedAt(child);
  return started !== null && started >= ticket.granted_at - CLOCK_TOLERANCE_MS && isCommandDigest(ticket.command_digest) &&
    runsDigestedCommand(child, ticket.command_digest);
}

// True when a holding ticket above this process holds the slot this command would wait for. See holdsAbove.
function heldByAncestor() {
  const ancestors = ancestorPids();
  if (ancestors.length === 0) return false;
  const dir = queueDir();
  const locked = withQueueLock(() => readLiveTickets(dir, Date.now()).some((t) => t.state === 'holding' && holdsAbove(t, ancestors)));
  if (!locked.acquired) throw new QueueBusyError('The check queue is busy.');
  return locked.value;
}

/**
 * Adds a waiting ticket for this process to the queue and returns it. With `tool`, the ticket is the tool ticket of that call; it keeps a digest
 * of the command of the call, never the command.
 */
export function enqueueCheckTicket({ label, cwd, tool = null }) {
  // Tickets of one process keep the order of their creation even within one millisecond.
  const createdAt = Math.max(Date.now(), lastCreatedAt + 1);
  lastCreatedAt = createdAt;
  const ticket = {
    version: TICKET_VERSION,
    id: tool === null ? randomUUID() : toolTicketId(tool.sessionId, tool.toolUseId),
    state: 'waiting',
    label,
    cwd,
    pid_namespace: PID_NAMESPACE,
    session_id: tool?.sessionId ?? null,
    agent_id: tool?.agentId || null,
    tool_use_id: tool?.toolUseId ?? null,
    command_digest: tool === null ? null : commandDigest(tool.command),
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

// Tool tickets: one per Bash or Monitor call that runs a heavy check. The file id comes from the call, so the hooks of the call find it.
const TOOL_PREFIX = 'tool-';
const TOOL_ID_HEX = 32;
// A row of `ps -axo pid=,ppid=,etime=`: the command line is read separately, since it can span several lines.
const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/;
const PS_ELAPSED = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d{2})$/;
// The `eval ` of a command line: at the start, or after a space, a bracket or an operator. APOSTROPHE_ESCAPE is how the Bash tool writes an
// apostrophe inside its single-quoted eval argument.
const EVAL_WORD = /(?:^|[\s;&|(])eval /g;
const APOSTROPHE_ESCAPE = `'"'"'`;
// The prefix that the Bash intercept rule tail puts in front of a pipeline (bash-intercept.mjs rewriteBashCommand). The digest of a call is taken
// before that rule runs, so the eval of a rewritten call carries this prefix and the digest does not.
const PIPEFAIL_PREFIX = 'set -o pipefail; ';

/** The file id of the tool ticket of a call: `tool-` and 32 hex digits of SHA-256 over the session id and the tool use id. */
export function toolTicketId(sessionId, toolUseId) {
  return `${TOOL_PREFIX}${createHash('sha256').update(`${sessionId}:${toolUseId}`).digest('hex').slice(0, TOOL_ID_HEX)}`;
}

/** Adds the waiting tool ticket of a Bash or Monitor call. A busy queue lock is retried for LOCK_WAIT_MS, then this rejects. */
export async function enqueueToolTicket({ label, cwd, sessionId, agentId, toolUseId, command }) {
  return retryWhileBusy(
    () => enqueueCheckTicket({ label, cwd, tool: { sessionId, agentId, toolUseId, command } }),
    Date.now() + LOCK_WAIT_MS,
  );
}

/**
 * Gives a granted tool ticket to the session process, which holds the slot until the call settles. Resolves false when the ticket is no
 * longer granted. A busy queue lock is retried for LOCK_WAIT_MS, then this rejects.
 */
export async function holdToolTicket(id, sessionPid) {
  return retryWhileBusy(() => {
    const path = ticketPath(queueDir(), id);
    const locked = withQueueLock(() => {
      const ticket = readTicket(path, `${id}.json`);
      if (ticket?.state !== 'holding') return false;
      const holder = { kind: 'tool', pid: sessionPid, start: recordedStartIdentity(sessionPid) };
      atomicWriteFileSync(path, `${JSON.stringify({ ...ticket, holder }, null, 2)}\n`);
      return true;
    });
    if (!locked.acquired) throw new QueueBusyError('The check queue is busy.');
    return locked.value;
  }, Date.now() + LOCK_WAIT_MS);
}

// The seconds of a ps elapsed time ([[dd-]hh:]mm:ss), or null for another shape.
function elapsedSeconds(text) {
  const match = PS_ELAPSED.exec(text);
  if (match === null) return null;
  return Number(match[1] ?? 0) * 86400 + Number(match[2] ?? 0) * 3600 + Number(match[3]) * 60 + Number(match[4]);
}

function sha256Of(text) {
  return createHash('sha256').update(text).digest('hex');
}

// The command as the shell line of a Bash call shows it, for matching. The shell of the call quotes the command in eval and adds `< /dev/null`
// after it, so quotes, backslashes and that redirection are dropped, and every run of whitespace is one space. ps on macOS writes a newline and
// a tab in an argument as `\012` and `\011`, so those count as whitespace too, before the backslashes are dropped. Both sides are normalized alike.
function normalizeCommand(text) {
  return String(text ?? '').replace(/\\01[12]/g, ' ').replace(/["'\\]/g, '').replace(/<\s*\/dev\/null/g, ' ').replace(/\s+/g, ' ').trim();
}

// The length and SHA-256 of the normalized command, without the text. Null for an empty command.
function commandDigest(command) {
  const text = normalizeCommand(command);
  return text === '' ? null : { length: text.length, sha256: sha256Of(text) };
}

function isCommandDigest(value) {
  return value !== null && typeof value === 'object' && Number.isSafeInteger(value.length) && value.length > 0 &&
    typeof value.sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.sha256);
}

// The command line of a process, or null when it cannot be read. Linux reads /proc, elsewhere ps.
function commandLineOf(pid) {
  if (process.platform === 'linux') {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ');
    } catch {
      return null;
    }
  }
  const ps = spawnSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
  return ps.status === 0 && typeof ps.stdout === 'string' ? ps.stdout : null;
}

// The index of the apostrophe that closes single-quoted text whose content starts at `from`, or -1. An apostrophe written as APOSTROPHE_ESCAPE
// is part of the text.
function singleQuoteEnd(line, from) {
  for (let i = from; i < line.length; i++) {
    if (line.startsWith(APOSTROPHE_ESCAPE, i)) i += APOSTROPHE_ESCAPE.length - 1;
    else if (line[i] === "'") return i;
  }
  return -1;
}

// The index of the double quote that closes double-quoted text whose content starts at `from`, or -1.
function doubleQuoteEnd(line, from) {
  for (let i = from; i < line.length; i++) {
    if (line[i] === '\\') i += 1;
    else if (line[i] === '"') return i;
  }
  return -1;
}

// The end of the eval argument that starts at `start`, read the way the shell reads a word: quoted text is kept as it is, and an unquoted
// argument ends at the first `;`, `|`, `<`, `>` (not `>&`), `&` (not `>&` or `<&`) or newline. Null when a quote is not closed.
function evalArgumentEnd(line, start) {
  for (let i = start; i < line.length;) {
    const c = line[i];
    if (c === "'") {
      const close = singleQuoteEnd(line, i + 1);
      if (close < 0) return null;
      i = close + 1;
    } else if (c === '"') {
      const close = doubleQuoteEnd(line, i + 1);
      if (close < 0) return null;
      i = close + 1;
    } else if (c === '\\') {
      i += 2;
    } else if (c === ';' || c === '|' || c === '<' || c === '\n' || (c === '>' && line[i + 1] !== '&') ||
      (c === '&' && line[i - 1] !== '>' && line[i - 1] !== '<')) {
      return i;
    } else {
      i += 1;
    }
  }
  return line.length;
}

// Whether a command line runs the command of the digest: the argument of an `eval ` in the raw line, normalized, is that command, compared
// whole, or that command with PIPEFAIL_PREFIX in front. A command that only begins with the digested text does not match.
function lineRunsDigest(line, digest) {
  for (const match of line.matchAll(EVAL_WORD)) {
    const start = match.index + match[0].length;
    const end = evalArgumentEnd(line, start);
    if (end === null) continue;
    const text = normalizeCommand(line.slice(start, end));
    const unprefixed = text.startsWith(PIPEFAIL_PREFIX) ? text.slice(PIPEFAIL_PREFIX.length) : text;
    if (isDigestedText(text, digest) || isDigestedText(unprefixed, digest)) return true;
  }
  return false;
}

function isDigestedText(text, digest) {
  return text.length === digest.length && sha256Of(text) === digest.sha256;
}

// Whether the command line of pid runs the command of the digest. Unreadable text counts as no.
function runsDigestedCommand(pid, digest) {
  const line = commandLineOf(pid);
  return line !== null && lineRunsDigest(line, digest);
}

// The one child of sessionPid that started at or after `since` and whose command line runs the command, as runsDigestedCommand decides. Null
// when there is not exactly one such child, when the command is empty, or when ps fails. ps lists the children without their command lines,
// since a command line can span several lines; each one is read on its own.
function soleCommandChild(sessionPid, since, command) {
  const digest = commandDigest(command);
  if (digest === null) return null;
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,etime='], { encoding: 'utf8', timeout: 2000 });
  if (ps.status !== 0 || typeof ps.stdout !== 'string') return null;
  const now = Date.now();
  const found = [];
  for (const row of ps.stdout.split('\n')) {
    const match = PS_ROW.exec(row);
    if (match === null || Number(match[2]) !== sessionPid) continue;
    const seconds = elapsedSeconds(match[3]);
    if (seconds === null || now - seconds * 1000 < since - CLOCK_TOLERANCE_MS) continue;
    if (runsDigestedCommand(Number(match[1]), digest)) found.push(Number(match[1]));
  }
  return found.length === 1 ? found[0] : null;
}

/**
 * Settles the tool ticket of a Bash or Monitor call when the call returns. A foreground call frees its slot. A background call keeps the
 * slot for the one command it started: the single child of the session that started after the grant and whose command line runs this
 * command (see commandDigest). That child then holds the slot as a process. Any other outcome frees the slot.
 */
export function settleToolTicket({ sessionId, toolUseId, command, background }) {
  const id = toolTicketId(sessionId, toolUseId);
  const path = ticketPath(queueDir(), id);
  if (!existsSync(path)) return;
  const ticket = readTicket(path, `${id}.json`);
  const toolHolding = ticket?.state === 'holding' && ticket.holder.kind === 'tool';
  const child = background && toolHolding ? soleCommandChild(ticket.holder.pid, ticket.granted_at, command) : null;
  if (child === null) {
    removeCheckTicket({ id });
    return;
  }
  // The lock is taken for the write only. When it stays busy the slot is freed: the same outcome as a call whose command is not found.
  const locked = withQueueLock(() => {
    const current = readTicket(path, `${id}.json`);
    if (current?.state !== 'holding' || current.holder.kind !== 'tool') return;
    const holder = { kind: 'process', pid: child, start: recordedStartIdentity(child) };
    atomicWriteFileSync(path, `${JSON.stringify({ ...current, holder }, null, 2)}\n`);
  });
  if (!locked.acquired) removeCheckTicket({ id });
}

// Removes the tool tickets that match and returns how many. A process holder is not a tool ticket: its command keeps the slot. Without the
// lock the matching files are removed as they are.
function releaseToolTickets(match) {
  const dir = queueDir();
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  const files = names.filter((name) => name.startsWith(TOOL_PREFIX) && name.endsWith('.json'));
  if (files.length === 0) return 0;
  const remove = () => {
    let removed = 0;
    for (const name of files) {
      const path = join(dir, name);
      const ticket = readTicket(path, name);
      if (ticket === null || !(ticket.state === 'waiting' || ticket.holder.kind === 'tool') || !match(ticket)) continue;
      rmSync(path, { force: true });
      removed += 1;
    }
    return removed;
  };
  const locked = withQueueLock(remove);
  return locked.acquired ? locked.value : remove();
}

/** Frees the tool ticket of one call. Returns how many tickets were freed (0 or 1). */
export function releaseToolTicket({ sessionId, toolUseId }) {
  const id = toolTicketId(sessionId, toolUseId);
  if (!existsSync(ticketPath(queueDir(), id))) return 0;
  return releaseToolTickets((ticket) => ticket.id === id);
}

/** Frees the tool tickets of a session: those of the main agent only (Stop), or those of its subagents too (Interrupt). */
export function releaseSessionToolTickets({ sessionId, includeAgents }) {
  return releaseToolTickets((ticket) => ticket.session_id === sessionId && (includeAgents || ticket.agent_id === null));
}

/** Frees the tool tickets of one subagent of a session (SubagentStop). */
export function releaseAgentToolTickets({ sessionId, agentId }) {
  return releaseToolTickets((ticket) => ticket.session_id === sessionId && ticket.agent_id === agentId);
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
