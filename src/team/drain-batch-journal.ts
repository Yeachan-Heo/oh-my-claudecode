import { closeSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { basename } from 'node:path';

export interface BatchTransaction {
  /** The value Git will write into each lock file, for refs where it is known. */
  refs: Map<string, string>;
  /** Every ref the transaction locks, including verified ones. */
  locked: Set<string>;
  /** The transaction updates HEAD with `option no-deref`. */
  noDeref?: boolean;
}

/** Read a file in bounded chunks so a large batch journal honors the deadline. */
export function readFileWithBudget(path: string, checkBudget: () => void): string {
  checkBudget();
  const fd = openSync(path, 'r');
  try {
    const chunks: Buffer[] = [];
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const bytes = readSync(fd, buffer, 0, buffer.length, null);
      if (bytes <= 0) break;
      chunks.push(Buffer.from(buffer.subarray(0, bytes)));
      checkBudget();
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

const BUDGET_CHECK_INTERVAL = 256;

// Split the input at transaction boundaries. Git may have read only part of it,
// so a later transaction in the same stream proves nothing about its locks.
export function parseBatchTransactions(
  input: string, format = 'text', checkBudget?: () => void,
): BatchTransaction[] {
  const transactions: BatchTransaction[] = [];
  let current: BatchTransaction | undefined;
  let noDeref = false;
  let records = 0;
  const check = () => {
    if (checkBudget && records++ % BUDGET_CHECK_INTERVAL === 0) checkBudget();
  };
  checkBudget?.();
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
    const transaction = open();
    if (noDeref && name === 'HEAD') transaction.noDeref = true;
    noDeref = false; // Git applies the option to the next ref command only.
    const { refs, locked } = transaction;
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
  const startsCommand = (token: string) =>
    /^(?:update|create|delete|verify|option|start|prepare|commit|abort)(?: |$)/.test(token);
  if (format === 'nul') {
    const length = input.length;
    let offset = 0;
    const has = () => offset < length || (offset === length && length > 0 && !input.endsWith('\0'));
    const peek = () => {
      const end = input.indexOf('\0', offset);
      return end === -1 ? input.slice(offset) : input.slice(offset, end);
    };
    const take = (): string | undefined => {
      if (!has()) return undefined;
      check();
      const token = peek();
      const end = input.indexOf('\0', offset);
      offset = end === -1 ? length + 1 : end + 1;
      return token;
    };
    for (;;) {
      const head = take();
      if (head === undefined) break;
      if (head === 'start' || head === 'prepare' || head === 'commit' || head === 'abort') {
        boundary(head);
        continue;
      }
      if (head.startsWith('option ')) {
        if (/^option\s+no-deref$/.test(head)) noDeref = true;
        continue;
      }
      const separator = head.indexOf(' ');
      const command = separator === -1 ? head : head.slice(0, separator);
      const name = separator === -1 ? '' : head.slice(separator + 1);
      if (command === 'update') {
        const value = take();
        const next = has() ? peek() : undefined;
        if (next !== undefined && !startsCommand(next)) take(); // oldvalue
        record('update', name, value);
      } else if (command === 'create') {
        record('create', name, take());
      } else if (command === 'delete' || command === 'verify') {
        const next = has() ? peek() : undefined;
        if (next !== undefined && !startsCommand(next)) take(); // oldvalue
        record(command, name);
      } else {
        break; // Unknown command; do not guess where the next record starts.
      }
    }
    checkBudget?.();
    return transactions;
  }
  let offset = 0;
  for (;;) {
    if (offset > input.length) break;
    check();
    const end = input.indexOf('\n', offset);
    const raw = end === -1 ? input.slice(offset) : input.slice(offset, end);
    offset = end === -1 ? input.length + 1 : end + 1;
    const line = raw.trim();
    if (!line || line.startsWith('#')) {
      if (end === -1) break;
      continue;
    }
    const [command, name, value] = line.split(/\s+/);
    if (command === 'option') {
      if (name === 'no-deref') noDeref = true;
      if (end === -1) break;
      continue;
    }
    if (command === 'start' || command === 'prepare' || command === 'commit' || command === 'abort') {
      boundary(command);
    } else {
      record(command, name, value);
    }
    if (end === -1) break;
  }
  checkBudget?.();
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
  checkBudget?: () => void,
): BatchTransaction | undefined {
  checkBudget?.();
  const hook = preparedHook(gitPids, pids);
  if (hook === undefined) return undefined;
  const candidates: BatchTransaction[] = [];
  for (const transaction of transactions) {
    checkBudget?.();
    let locked = true;
    for (const name of transaction.locked) {
      checkBudget?.();
      const lock = lockFor(name);
      if (lock && !lstatSync(lock, { throwIfNoEntry: false })) {
        locked = false;
        break;
      }
    }
    if (!locked) continue;
    candidates.push(transaction);
    if (candidates.length > 1) break;
  }
  checkBudget?.();
  // The same hook must span the lock checks, or they may describe two transactions.
  return candidates.length === 1 && preparedHook(gitPids, [hook]) === hook ? candidates[0] : undefined;
}
