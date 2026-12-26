import { operationRefs } from './drain-hook-proxy.js';
import {
  existsSync, linkSync, lstatSync, mkdirSync, opendirSync, readdirSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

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
      const pin = (source: string, target: string) => {
        if (cancelled) {
          const sourceStat = lstatSync(source, { bigint: true, throwIfNoEntry: false });
          if (!sourceStat?.isFile()) return;
          // A lock created after cancellation belongs to another writer.
          if (cancelStat?.isFile() && sourceStat.mtimeNs > cancelStat.mtimeNs) return;
        }
        if (sameFile(source, target)) return;
        const evidence = join(scratch, 'open', relative(common, source));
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
      try { writeFileSync(cancelPath, ''); } catch { /* The timer still terminates Git. */ }
      if (!(error instanceof DrainTimeout)) {
        try { unlinkSync(pending); } catch { /* Never remove a lock by name alone. */ }
      }
    }
  }
}

// Parse the value Git will write into each lock file. Only refs whose exact
// lock contents are known can provide ownership evidence.
export function parseBatchRefs(input: string, format = 'text'): Map<string, string> {
  const refs = new Map<string, string>();
  const record = (command: string, name: string, value?: string) => {
    if (!name) return;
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
      if (/^(?:start|prepare|commit|abort)$/.test(head) || head.startsWith('option ')) continue;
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
    return refs;
  }
  for (const raw of input.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [command, name, value] = line.split(/\s+/);
    record(command, name, value);
  }
  return refs;
}

function intentWriterAlive(intent: string): boolean {
  try {
    const [pid, start] = readFileSync(intent + '.owner', 'utf8').trim().split(' ');
    if (!/^\d+$/.test(pid ?? '') || !/^\d+$/.test(start ?? '')) return false;
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] !== 'Z' && fields[19] === start;
  } catch {
    return false;
  }
}

function lockContentsMatch(lock: string, newOid: string): boolean {
  try {
    const raw = readFileSync(lock, 'utf8');
    return raw === newOid || raw === newOid + '\n';
  } catch {
    return false;
  }
}

function removeIntentMetadata(intent: string): void {
  for (const suffix of ['', '.prefix', '.format', '.start', '.owner']) {
    try { unlinkSync(intent + suffix); } catch { /* Metadata already consumed. */ }
  }
}

function captureIntentFile(scratch: string, leader: string, intent: string, checkBudget: () => void, budget: PinBudget, removeCompleted: boolean): void {
  if (!intentWriterAlive(intent)) {
    // A finished or crashed writer cannot prove ownership of surviving locks.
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
  let threshold: bigint | undefined;
  try {
    const raw = readFileSync(intent + '.start', 'utf8').trim();
    if (/^\d+$/.test(raw)) threshold = BigInt(raw);
  } catch { /* Fall back to the published metadata timestamp. */ }
  if (threshold === undefined) {
    threshold = lstatSync(intent + '.prefix', { bigint: true, throwIfNoEntry: false })?.mtimeNs;
  }
  const capture = (source: string, target: string) => {
    checkBudget();
    const sourceStat = lstatSync(source, { bigint: true, throwIfNoEntry: false });
    if (!sourceStat?.isFile()) return;
    // Locks that predate this writer belong to another process.
    if (threshold !== undefined && sourceStat.ctimeNs < threshold) return;
    if (sameFile(source, target)) return;
    const evidence = join(scratch, 'open', relative(common, source));
    mkdirSync(dirname(target), { recursive: true });
    if (existsSync(evidence)) {
      if (sameFile(source, evidence)) {
        renameSync(evidence, target);
        budget.pins++;
      }
      return;
    }
    if (existsSync(target)) return; // Never capture a replacement for an owned pin.
    try {
      linkSync(source, target);
      budget.pins++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  };
  let format = 'text';
  try { format = readFileSync(intent + '.format', 'utf8').trim() || 'text'; } catch { /* Default text protocol. */ }
  let hasDelete = false;
  for (const [name, newOid] of parseBatchRefs(readFileSync(intent, 'utf8'), format)) {
    checkBudget();
    if (operationRefs.includes(name)) {
      const lock = checkoutFile(writer, name + '.lock');
      if (lock && lockContentsMatch(lock, newOid)) capture(lock, join(scratch, pseudoPrefix + name + '-pin'));
      continue;
    }
    if (!name.startsWith('refs/')) continue;
    const privateRef = /^refs\/(bisect|worktree|rewritten)\//.test(name);
    const root = privateRef ? writer : common;
    const lock = checkoutFile(root, name + '.lock');
    if (!lock || !lockContentsMatch(lock, newOid)) continue;
    if (newOid === '') hasDelete = true;
    capture(lock, join(scratch, privateRef ? prefix : '', name === leader ? 'leader-pin' : name + '.lock'));
    if (name === leader && existsSync(join(writer, 'HEAD.lock')) &&
        (!prefix || readFileSync(join(writer, 'HEAD'), 'utf8').trim() === `ref: ${leader}`)) {
      capture(join(writer, 'HEAD.lock'), join(scratch, pseudoPrefix + 'HEAD-pin'));
    }
  }
  if (hasDelete) {
    const packedLock = join(common, 'packed-refs.lock');
    let packedMatches = lockContentsMatch(packedLock, '');
    if (!packedMatches) {
      try {
        packedMatches = readFileSync(packedLock, 'utf8') === readFileSync(join(common, 'packed-refs'), 'utf8');
      } catch { /* No replacement packed store to compare. */ }
    }
    if (packedMatches) capture(packedLock, join(scratch, 'packed-refs.lock'));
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
      const root = /^(open\/|refs\/(bisect|worktree|rewritten)\/)/.test(name) ? dir : commonDir(dir);
      const lock = checkoutFile(root, name.replace(/^open\//, ''));
      const pin = join(scratch, name);
      if (lock && sameFile(pin, lock)) unlinkSync(lock);
      // Consume completed pins so the next claimant resumes at remaining locks.
      unlinkSync(pin);
    }
  } finally {
    entries.closeSync();
  }
}
