import { operationRefs } from './drain-hook-proxy.js';
import {
  existsSync, linkSync, lstatSync, mkdirSync, opendirSync, readdirSync, readFileSync, readlinkSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

export class DrainTimeout extends Error {}

export function remaining(deadline: number): number {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new DrainTimeout();
  return ms;
}

export function sameFile(a: string, b: string): boolean {
  const left = lstatSync(a, { bigint: true, throwIfNoEntry: false });
  const right = lstatSync(b, { bigint: true, throwIfNoEntry: false });
  return !!left?.isFile() && !!right?.isFile() && left.ino !== 0n && left.ino === right.ino && left.dev === right.dev;
}

export function commonDir(dir: string): string {
  return resolve(dir, readFileSync(join(dir, 'commondir'), 'utf8').trim());
}

// Never follow a directory symlink out of the merger when inspecting an
// incoming Git path. A blocked path cannot be a new checkout file.
export function checkoutFile(root: string, name: string): string | undefined {
  const parts = name.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' ||
      (process.platform === 'win32' && /[\\:]/.test(part)))) return;
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) return;
  }
  return join(root, name);
}

export interface PinBudget { pins: number; exhausted: boolean }

function ppidDescendants(root: number): number[] {
  let ids: string[];
  try {
    ids = readdirSync('/proc');
  } catch {
    return [root];
  }
  const children = new Map<number, number[]>();
  for (const id of ids) {
    if (!/^\d+$/.test(id)) continue;
    try {
      const stat = readFileSync(`/proc/${id}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(fields[1]);
      if (!Number.isSafeInteger(ppid) || ppid < 0) continue;
      let list = children.get(ppid);
      if (!list) children.set(ppid, list = []);
      list.push(Number(id));
    } catch { /* Processes may exit while scanning. */ }
  }
  const pids: number[] = [];
  const pending = [root];
  while (pending.length > 0 && pids.length < 256) {
    const pid = pending.pop()!;
    pids.push(pid);
    for (const child of children.get(pid) ?? []) pending.push(child);
  }
  return pids;
}

// Candidate writers are the reservation-marked process and its descendants.
export function processTreePids(root: number): number[] {
  if (process.platform !== 'linux' || !Number.isSafeInteger(root) || root <= 0) return [];
  const pids: number[] = [];
  const pending = [root];
  let enumerated = false;
  while (pending.length > 0 && pids.length < 256) {
    const pid = pending.pop()!;
    pids.push(pid);
    let tids: string[];
    try {
      tids = readdirSync(`/proc/${pid}/task`);
    } catch { /* The process may have exited. */ continue; }
    for (const tid of tids) {
      try {
        const children = readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8').trim();
        enumerated = true;
        if (!children) continue;
        for (const child of children.split(/\s+/)) {
          const id = Number(child);
          if (Number.isSafeInteger(id) && id > 0) pending.push(id);
        }
      } catch { /* Fall back to a PPID scan when children is unavailable. */ }
    }
  }
  if (!enumerated) return ppidDescendants(root);
  return pids;
}

export function openLockIdentities(pids: number[]): Set<string> {
  const identities = new Set<string>();
  if (process.platform !== 'linux') return identities;
  for (const pid of pids) {
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = statSync(`/proc/${pid}/fd/${fd}`, { bigint: true, throwIfNoEntry: false });
        if (!target?.isFile()) continue;
        const flags = /^flags:\s+([0-7]+)/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8'));
        if (!flags || !(parseInt(flags[1], 8) & 3)) continue;
        identities.add(`${target.dev}:${target.ino}`);
      } catch { /* Descriptors can close while scanning. */ }
    }
  }
  return identities;
}

// Reject unacknowledged transactions early enough for Git to roll back.
// A partial capture must never acknowledge the batch or be replayed at timeout.
export function captureBatches(scratch: string, leader: string, deadline: number, budget: PinBudget, allowCancelled = false): void {
  const checkBudget = () => {
    if (Date.now() >= deadline - 100) {
      budget.exhausted = true;
      throw new DrainTimeout();
    }
  };
  const dir = dirname(scratch);
  let files: string[];
  try {
    files = readdirSync(scratch);
  } catch {
    return; // A missing reservation must not prevent deadline enforcement.
  }
  for (const file of files) {
    if (!/^transaction-\d+\.pending$/.test(file)) continue;
    const pending = join(scratch, file);
    const cancelPath = pending.replace(/pending$/, 'cancel');
    const cancelled = existsSync(cancelPath);
    if (cancelled && !allowCancelled) continue;
    const cancelStat = cancelled ? lstatSync(cancelPath, { bigint: true, throwIfNoEntry: false }) : undefined;
    try {
      checkBudget();
      const common = commonDir(dir);
      // The hook publishes its validated private pin prefix before .pending.
      const prefix = readFileSync(pending.replace(/pending$/, 'writer'), 'utf8');
      if (prefix && prefix !== 'main/' && !/^worktrees\/(?!\.{1,2}\/)[^/\\]+\/$/.test(prefix)) {
        throw new Error('Invalid batch worktree');
      }
      const writer = prefix === 'main/' ? common : prefix ? join(common, prefix) : dir;
      const pseudoPrefix = prefix === 'main/' ? 'common-' : prefix;
      const openRoot = join(scratch, 'open', file.replace(/\.pending$/, ''));
      const pin = (source: string, target: string) => {
        if (cancelled) {
          const sourceStat = lstatSync(source, { bigint: true, throwIfNoEntry: false });
          if (!sourceStat?.isFile()) return;
          // A lock created after cancellation belongs to another writer.
          if (cancelStat?.isFile() && sourceStat.mtimeNs > cancelStat.mtimeNs) return;
        }
        if (sameFile(source, target)) return;
        const evidence = join(openRoot, relative(common, source));
        mkdirSync(dirname(target), { recursive: true });
        if (existsSync(evidence)) {
          if (!sameFile(source, evidence) && !cancelled) throw new Error('Batch lock changed before acknowledgement');
          renameSync(evidence, target);
        } else {
          if (existsSync(target)) unlinkSync(target);
          try {
            linkSync(source, target);
          } catch (error) {
            if (cancelled && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
          }
        }
        budget.pins++;
      };
      for (const line of readFileSync(pending, 'utf8').trimEnd().split('\n')) {
        checkBudget();
        const [, , name] = line.split(' ');
        if (operationRefs.includes(name)) {
          // Git may report HEAD alongside the leader without a separate lock.
          const pseudo = join(writer, name + '.lock');
          if (existsSync(pseudo)) pin(pseudo, join(scratch, pseudoPrefix + name + '-pin'));
          continue;
        }
        const privateRef = /^refs\/(bisect|worktree|rewritten)\//.test(name);
        const root = privateRef ? writer : common;
        const lock = checkoutFile(root, name + '.lock');
        if (!lock || !name.startsWith('refs/')) throw new Error('Invalid batch ref');
        if (cancelled && !lstatSync(lock, { throwIfNoEntry: false })) continue;
        pin(lock, join(scratch, privateRef ? prefix : '', name === leader ? 'leader-pin' : name + '.lock'));
        if (name === leader && existsSync(join(writer, 'HEAD.lock')) &&
            (!prefix || readFileSync(join(writer, 'HEAD'), 'utf8').trim() === `ref: ${leader}`)) {
          pin(join(writer, 'HEAD.lock'), join(scratch, pseudoPrefix + 'HEAD-pin'));
        }
      }
      checkBudget();
      if (cancelled) {
        try { unlinkSync(pending); } catch { /* Scratch cleanup will remove it. */ }
        try { unlinkSync(cancelPath); } catch { /* Scratch cleanup will remove it. */ }
      } else {
        renameSync(pending, pending.replace(/pending$/, 'pinned'));
      }
    } catch (error) {
      // Cancel the handoff so the hook rejects and Git rolls back. Keep the
      // metadata when cancellation interrupts capture so timeout cleanup can
      // account for every remaining lock before releasing the reservation.
      // Create the marker only once: its time separates this batch's locks from later writers' locks.
      try { writeFileSync(cancelPath, '', { flag: 'wx' }); } catch { /* Already cancelled, or the timer still terminates Git. */ }
      if (!(error instanceof DrainTimeout)) {
        try { unlinkSync(pending); } catch { /* Never remove a lock by name alone. */ }
      }
    }
  }
}

export interface BatchTransaction {
  /** The value Git will write into each lock file, for refs where it is known. */
  refs: Map<string, string>;
  /** Every ref the transaction locks, including verified ones. */
  locked: Set<string>;
}

// Split the input at transaction boundaries. Git may have read only part of it,
// so a later transaction in the same stream proves nothing about its locks.
export function parseBatchTransactions(input: string, format = 'text'): BatchTransaction[] {
  const transactions: BatchTransaction[] = [];
  let current: BatchTransaction | undefined;
  const open = () => {
    if (!current) transactions.push(current = { refs: new Map(), locked: new Set() });
    return current;
  };
  const boundary = (command: string) => {
    if (command === 'prepare') return;
    current = undefined;
    if (command === 'start') open();
  };
  const record = (command: string, name: string, value?: string) => {
    const { refs, locked } = open();
    if (!name) return;
    locked.add(name);
    if (command === 'delete') {
      refs.set(name, '');
      return;
    }
    if (command !== 'update' && command !== 'create') return;
    if (!value || !/^[0-9a-fA-F]{40,64}$/.test(value)) return;
    refs.set(name, /^0+$/.test(value) ? '' : value.toLowerCase());
  };
  if (format === 'nul') {
    const tokens = input.split('\0');
    if (tokens.at(-1) === '') tokens.pop();
    const startsCommand = (token: string) =>
      /^(?:update|create|delete|verify|option|start|prepare|commit|abort)(?: |$)/.test(token);
    for (let index = 0; index < tokens.length;) {
      const head = tokens[index++];
      if (head === 'start' || head === 'prepare' || head === 'commit' || head === 'abort') {
        boundary(head);
        continue;
      }
      if (head.startsWith('option ')) continue;
      const separator = head.indexOf(' ');
      const command = separator === -1 ? head : head.slice(0, separator);
      const name = separator === -1 ? '' : head.slice(separator + 1);
      if (command === 'update') {
        const value = tokens[index++];
        if (index < tokens.length && !startsCommand(tokens[index])) index++; // oldvalue
        record('update', name, value);
      } else if (command === 'create') {
        record('create', name, tokens[index++]);
      } else if (command === 'delete' || command === 'verify') {
        if (index < tokens.length && !startsCommand(tokens[index])) index++; // oldvalue
        record(command, name);
      } else {
        break; // Unknown command; do not guess where the next record starts.
      }
    }
    return transactions;
  }
  for (const raw of input.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [command, name, value] = line.split(/\s+/);
    if (command === 'start' || command === 'prepare' || command === 'commit' || command === 'abort') {
      boundary(command);
      continue;
    }
    if (command !== 'option') record(command, name, value);
  }
  return transactions;
}

// Git holds every lock of a transaction while its prepared hook runs. Other
// phases, and other children of Git, prove nothing about its locks.
function preparedHook(gitPids: number[], pids: number[]): number | undefined {
  return pids.find(pid => {
    try {
      const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      if (argv.at(-1) !== 'prepared' || !argv.some(arg => basename(arg) === 'reference-transaction')) return false;
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return fields[0] !== 'Z' && gitPids.includes(Number(fields[1]));
    } catch {
      return false;
    }
  });
}

/**
 * The transaction Git is holding in its prepared hook. A transaction with a
 * missing lock cannot be it. When more than one remains, a foreign writer may
 * hold the locks of a transaction Git has not read or has finished, so none is
 * returned.
 */
export function preparedTransaction(
  transactions: BatchTransaction[], gitPids: number[], pids: number[], lockFor: (name: string) => string | undefined,
): BatchTransaction | undefined {
  const hook = preparedHook(gitPids, pids);
  if (hook === undefined) return undefined;
  const candidates = transactions.filter(({ locked }) => [...locked].every(name => {
    const lock = lockFor(name);
    return !lock || lstatSync(lock, { throwIfNoEntry: false });
  }));
  // The same hook must span the lock checks, or they may describe two transactions.
  return candidates.length === 1 && preparedHook(gitPids, [hook]) === hook ? candidates[0] : undefined;
}

function intentWriterPids(intent: string): number[] | undefined {
  let owner: string;
  try {
    owner = readFileSync(intent + '.owner', 'utf8').trim();
  } catch {
    return undefined;
  }
  const [pidText, start] = owner.split(' ');
  if (!/^\d+$/.test(pidText ?? '') || !/^\d+$/.test(start ?? '')) return undefined;
  const pid = Number(pidText);
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z' || fields[19] !== start) return [];
    return processTreePids(pid);
  } catch {
    // A recorded but exited writer still leaves an incomplete batch intent.
    return [];
  }
}

/**
 * Find stopped Git children of recorded batch writers. Resuming one only to
 * reach its prepared hook records positive lock ownership without deleting
 * any lock before reservation cleanup.
 */
export function stoppedBatchWriters(scratch: string): number[] {
  let files: string[];
  try {
    files = readdirSync(scratch);
  } catch {
    return [];
  }
  const stopped = new Set<number>();
  for (const file of files) {
    if (!/^transaction-\d+\.input$/.test(file)) continue;
    const pids = intentWriterPids(join(scratch, file));
    if (!pids) continue;
    for (const pid of pids) {
      try {
        if (basename(readlinkSync(`/proc/${pid}/exe`)) !== 'git') continue;
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (fields[0] === 'T' || fields[0] === 't') stopped.add(pid);
      } catch { /* The writer may have exited while scanning. */ }
    }
  }
  return [...stopped];
}

export function resumeBatchWriters(pids: number[]): void {
  for (const pid of pids) {
    try { process.kill(pid, 'SIGCONT'); } catch { /* Already exited. */ }
  }
}

export function batchWriterAlive(pids: number[]): boolean {
  return pids.some(pid => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2)[0];
      return state !== 'Z' && state !== 'X';
    } catch {
      return false;
    }
  });
}

function removeIntentMetadata(intent: string): void {
  for (const suffix of ['', '.prefix', '.format', '.start', '.owner']) {
    try { unlinkSync(intent + suffix); } catch { /* Metadata already consumed. */ }
  }
}

function captureIntentFile(scratch: string, leader: string, intent: string, checkBudget: () => void, budget: PinBudget, removeCompleted: boolean): void {
  const pids = intentWriterPids(intent);
  if (!pids) {
    // Missing ownership metadata cannot be resumed or verified.
    removeIntentMetadata(intent);
    return;
  }
  const prefix = readFileSync(intent + '.prefix', 'utf8');
  if (prefix && prefix !== 'main/' && !/^worktrees\/(?!\.{1,2}\/)[^/\\]+\/$/.test(prefix)) {
    throw new Error('Invalid batch worktree');
  }
  const dir = dirname(scratch);
  const common = commonDir(dir);
  const writer = prefix === 'main/' ? common : prefix ? join(common, prefix) : dir;
  const pseudoPrefix = prefix === 'main/' ? 'common-' : prefix;
  const evidenceFor = (source: string) => join(scratch, 'open', relative(common, source));
  type FileIdentity = { dev: bigint; ino: bigint };
  const fileIdentity = (path: string): FileIdentity | undefined => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return stat?.isFile() && stat.ino !== 0n ? { dev: stat.dev, ino: stat.ino } : undefined;
  };
  const capture = (source: string, target: string, proven?: FileIdentity) => {
    checkBudget();
    const sourceStat = lstatSync(source, { bigint: true, throwIfNoEntry: false });
    if (!sourceStat?.isFile()) return;
    // A proven lock or this capture's own snapshot must still be the inode at
    // the path. A replacement belongs to another writer and must stay live.
    const expected = proven ?? { dev: sourceStat.dev, ino: sourceStat.ino };
    if (sourceStat.dev !== expected.dev || sourceStat.ino !== expected.ino) return;
    if (sameFile(source, target)) return;
    const evidence = evidenceFor(source);
    mkdirSync(dirname(target), { recursive: true });
    if (existsSync(evidence)) {
      if (sameFile(source, evidence)) {
        renameSync(evidence, target);
        budget.pins++;
        return;
      }
      // Evidence for a replaced lock belongs to the previous inode.
      try { unlinkSync(evidence); } catch { /* Another capture may consume it. */ }
    }
    if (existsSync(target)) return; // Never capture a replacement for an owned pin.
    try {
      linkSync(source, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const pinned = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!pinned?.isFile() || pinned.dev !== expected.dev || pinned.ino !== expected.ino) {
      // The hardlink caught a replacement lock; drop only our own link.
      try { unlinkSync(target); } catch { /* Another capture may consume it. */ }
      return;
    }
    budget.pins++;
  };
  let format = 'text';
  try { format = readFileSync(intent + '.format', 'utf8').trim() || 'text'; } catch { /* Default text protocol. */ }
  let openLocks: Set<string> | undefined;
  const ownsOpenIdentity = (identity: FileIdentity): boolean => {
    if (process.platform !== 'linux') return false;
    openLocks ??= openLockIdentities(pids);
    return openLocks.has(`${identity.dev}:${identity.ino}`);
  };
  const gitPids: number[] = [];
  for (const pid of pids) {
    try {
      if (basename(readlinkSync(`/proc/${pid}/exe`)) === 'git') gitPids.push(pid);
    } catch { /* A process may exit while inspected. */ }
  }
  const lockMatches = (lock: string, newOid: string): boolean => {
    try {
      const raw = readFileSync(lock, 'utf8');
      return raw === newOid || raw === newOid + '\n';
    } catch {
      return false;
    }
  };
  // Direct per-ref evidence: a writable descriptor in the writer tree or a
  // persisted hardlink of the same inode from an earlier open-lock scan.
  const provenLock = (lock: string): FileIdentity | undefined => {
    const identity = fileIdentity(lock);
    if (!identity) return undefined;
    if (ownsOpenIdentity(identity)) return identity;
    const evidence = lstatSync(evidenceFor(lock), { bigint: true, throwIfNoEntry: false });
    return evidence?.isFile() && evidence.ino === identity.ino && evidence.dev === identity.dev ? identity : undefined;
  };
  // Git reaches a hook only after every transaction ref is locked. A writer
  // that is merely reading input or waiting on a lock has no such evidence.
  const lockFor = (name: string) => {
    const own = operationRefs.includes(name) || /^refs\/(bisect|worktree|rewritten)\//.test(name);
    return checkoutFile(own ? writer : common, name + '.lock');
  };
  const transactions = parseBatchTransactions(readFileSync(intent, 'utf8'), format);
  const prepared = preparedTransaction(transactions, gitPids, pids, lockFor);
  for (const transaction of transactions) {
    const reachedHook = transaction === prepared;
    let hasDelete = false;
    type Entry = { name: string; newOid: string; lock: string | undefined; target: string; proven: FileIdentity | undefined };
    const entries: Entry[] = [];
    for (const [name, newOid] of transaction.refs) {
      checkBudget();
      const deletion = newOid === '' || /^0+$/.test(newOid);
      if (operationRefs.includes(name)) {
        const lock = lockFor(name);
        entries.push({ name, newOid, lock, target: join(scratch, pseudoPrefix + name + '-pin'), proven: lock ? provenLock(lock) : undefined });
        continue;
      }
      if (!name.startsWith('refs/')) continue;
      if (deletion) hasDelete = true;
      const privateRef = /^refs\/(bisect|worktree|rewritten)\//.test(name);
      const lock = lockFor(name);
      entries.push({ name, newOid, lock, target: join(scratch, privateRef ? prefix : '', name === leader ? 'leader-pin' : name + '.lock'), proven: lock ? provenLock(lock) : undefined });
    }
    let frontier = -1;
    for (let index = 0; index < entries.length; index++) {
      if (entries[index].proven) frontier = index;
    }
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      checkBudget();
      if (!entry.lock) continue;
      // Lock order follows the transaction; direct evidence at a later ref also
      // proves the earlier matching locks in that prefix. Never infer ownership
      // from matching OID, contents or timestamps for locks after the frontier.
      if (!entry.proven && !reachedHook && !(index < frontier && lockMatches(entry.lock, entry.newOid))) continue;
      if (!entry.proven && reachedHook && !lockMatches(entry.lock, entry.newOid)) continue;
      capture(entry.lock, entry.target, entry.proven);
      if (entry.name === leader && existsSync(join(writer, 'HEAD.lock')) &&
          (!prefix || readFileSync(join(writer, 'HEAD'), 'utf8').trim() === `ref: ${leader}`)) {
        const headLock = join(writer, 'HEAD.lock');
        const headIdentity = fileIdentity(headLock);
        if (headIdentity && ownsOpenIdentity(headIdentity)) capture(headLock, join(scratch, pseudoPrefix + 'HEAD-pin'), headIdentity);
      }
    }
    if (hasDelete) {
      const packedLock = join(common, 'packed-refs.lock');
      const packedIdentity = fileIdentity(packedLock);
      if (packedIdentity && ownsOpenIdentity(packedIdentity)) capture(packedLock, join(scratch, 'packed-refs.lock'), packedIdentity);
    }
  }
  checkBudget();
  if (removeCompleted) removeIntentMetadata(intent);
}

// The hook proxy records each update-ref --stdin batch before Git acquires
// locks. Pin locks acquired before reference-transaction prepared so timeout
// cleanup can still release them after the writer is killed.
export function captureBatchIntents(scratch: string, leader: string, deadline: number, budget: PinBudget, removeCompleted = true): void {
  const checkBudget = () => {
    if (Date.now() >= deadline - 100) {
      budget.exhausted = true;
      throw new DrainTimeout();
    }
  };
  let files: string[];
  try {
    files = readdirSync(scratch);
  } catch {
    return;
  }
  for (const file of files) {
    if (!/^transaction-\d+\.input$/.test(file)) continue;
    const intent = join(scratch, file);
    try {
      checkBudget();
      captureIntentFile(scratch, leader, intent, checkBudget, budget, removeCompleted);
    } catch (error) {
      if (error instanceof DrainTimeout) return; // Keep intent metadata for recovery.
      removeIntentMetadata(intent);
    }
  }
}

export function hasPendingBatches(scratch: string): boolean {
  try {
    return readdirSync(scratch).some(name => /^transaction-\d+\.pending$/.test(name));
  } catch {
    return false;
  }
}

export function ownedBatchRefs(scratch: string): number {
  let total = 0;
  try {
    for (const file of readdirSync(scratch)) {
      if (!/^transaction-\d+\.owned$/.test(file)) continue;
      const lines = readFileSync(join(scratch, file), 'utf8').trimEnd();
      if (lines) total += lines.split('\n').length;
    }
  } catch { /* The reservation may already be gone. */ }
  return total;
}

/**
 * Persist inode evidence for ref locks recorded by a prepared update-ref
 * hook. The writer is paused in the hook, so linking the current lock inodes
 * keeps later cleanup from touching a replacement lock at the same path.
 */
export function captureOwnedLocks(scratch: string, leader?: string): void {
  let files: string[];
  try {
    files = readdirSync(scratch);
  } catch {
    return;
  }
  let common: string;
  try {
    common = commonDir(dirname(scratch));
  } catch {
    return;
  }
  for (const file of files) {
    if (!/^transaction-\d+\.owned$/.test(file)) continue;
    const id = file.replace(/\.owned$/, '');
    let prefix: string;
    try {
      prefix = readFileSync(join(scratch, id + '.writer'), 'utf8');
    } catch {
      continue;
    }
    if (prefix && prefix !== 'main/' && !/^worktrees\/(?!\.{1,2}\/)[^/\\]+\/$/.test(prefix)) continue;
    const writer = prefix === 'main/' ? common : prefix ? join(common, prefix) : dirname(scratch);
    const openRoot = join(scratch, 'open', id);
    const ensured = new Set<string>();
    const pin = (source: string) => {
      const relativePath = relative(common, source);
      if (relativePath.startsWith('..') || relativePath.startsWith('/')) return;
      const target = join(openRoot, relativePath);
      try {
        const current = lstatSync(source, { bigint: true, throwIfNoEntry: false });
        if (!current?.isFile() || !current.ino) return;
        const dir = dirname(target);
        if (!ensured.has(dir)) {
          mkdirSync(dir, { recursive: true });
          ensured.add(dir);
        }
        const pinned = lstatSync(target, { bigint: true, throwIfNoEntry: false });
        if (pinned?.isFile()) {
          if (pinned.dev === current.dev && pinned.ino === current.ino) return;
          unlinkSync(target);
        }
        linkSync(source, target);
      } catch { /* The lock vanished or cannot be pinned. */ }
    };
    let lines: string[];
    try {
      lines = readFileSync(join(scratch, file), 'utf8').trimEnd().split('\n');
    } catch {
      continue;
    }
    for (const line of lines) {
      const name = line.split(' ')[2];
      if (!name) continue;
      const operation = operationRefs.includes(name);
      if (!operation && !name.startsWith('refs/')) continue;
      const privateRef = /^refs\/(bisect|worktree|rewritten)\//.test(name);
      const source = checkoutFile(operation || privateRef ? writer : common, name + '.lock');
      if (source) pin(source);
      let headPointsLeader = !prefix;
      if (!headPointsLeader) {
        try { headPointsLeader = readFileSync(join(writer, 'HEAD'), 'utf8').trim() === `ref: ${leader}`; } catch { /* No leader HEAD. */ }
      }
      if (!operation && name === leader && headPointsLeader && existsSync(join(writer, 'HEAD.lock'))) {
        pin(join(writer, 'HEAD.lock'));
      }
    }
  }
}

export function promoteOwnedBatches(scratch: string): void {
  try {
    for (const file of readdirSync(scratch)) {
      if (!/^transaction-\d+\.owned$/.test(file)) continue;
      const owned = join(scratch, file);
      const pending = owned.replace(/\.owned$/, '.pending');
      if (!existsSync(pending)) renameSync(owned, pending);
    }
  } catch { /* Recovery keeps the marker when promotion cannot finish. */ }
}

export function hasBatchIntents(scratch: string): boolean {
  try {
    return readdirSync(scratch).some(name => /^transaction-\d+\.input$/.test(name));
  } catch {
    return false;
  }
}

// Count every pin in the reservation tree, including pins created by hook
// proxies without going through captureBatches(). Stops once the limit is
// exceeded so the check stays bounded on a large reservation.
export function countPins(scratch: string, limit = 4096): number {
  let count = 0;
  const directories = [scratch];
  while (directories.length > 0) {
    const directory = directories.pop()!;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        directories.push(join(directory, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.lock') && !entry.name.endsWith('-pin') && entry.name !== 'packed-refs.new') continue;
      if (++count > limit) return count;
    }
  }
  return count;
}

export function releaseRefPins(scratch: string, deadline: number, dir = dirname(scratch), prefix = 'refs'): void {
  const directory = join(scratch, prefix);
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
  const entries = opendirSync(directory);
  try {
    for (let entry; (entry = entries.readSync());) {
      remaining(deadline);
      const name = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) releaseRefPins(scratch, deadline, dir, name);
      if (!entry.isFile() || !name.endsWith('.lock')) continue;
      // Descriptor pins mirror paths relative to the common Git directory.
      // Batch evidence nests one transaction directory under open/ so stale
      // pins from an earlier hook transaction cannot claim the next batch.
      const root = /^(open\/|refs\/(bisect|worktree|rewritten)\/)/.test(name) ? dir : commonDir(dir);
      const lock = checkoutFile(root, name.replace(/^open\/(?:transaction-\d+\/)?/, ''));
      const pin = join(scratch, name);
      if (lock && sameFile(pin, lock)) unlinkSync(lock);
      // Consume completed pins so the next claimant resumes at remaining locks.
      unlinkSync(pin);
    }
  } finally {
    entries.closeSync();
  }
}
