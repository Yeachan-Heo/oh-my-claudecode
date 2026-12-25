import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** A lease counts as held while its holder is alive and refreshed within this window. */
export const LEASE_TTL_MS = 30_000;
/** How often the holder refreshes its lease. */
export const LEASE_REFRESH_MS = 10_000;

/** Who is asking for a lease. Tests inject the clock and the liveness check. */
export interface LeaseOwner {
  readonly pid: number;
  now(): number;
  isAlive(pid: number): boolean;
}

interface LeaseRecord {
  pid: number;
  refreshedAt: number;
}

export const processLeaseOwner: LeaseOwner = {
  pid: process.pid,
  now: () => Date.now(),
  isAlive: processIsAlive,
};

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * True when the lease file cannot be renamed because the OS refuses it, as Windows does for a file another process has
 * open. The lease file is then left as it was, so the caller can try again later.
 */
export function isRefusedRename(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

/**
 * Takes the lease at `path` unless a live holder has it. A stale or unreadable lease is replaced.
 * The file is created with a hard link from a staged file, so no reader sees a partly written lease.
 */
export function acquireLease(path: string, owner: LeaseOwner): boolean {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (createLease(path, { pid: owner.pid, refreshedAt: owner.now() })) return true;
    const current = readLease(path);
    if (current && isLive(current, owner)) return false;
    removeStaleLease(path, current);
  }
  return false;
}

/**
 * A lease younger than this is replaced in place by refreshLease; an older one is taken aside first. It sits just under
 * the TTL: a lease younger than the TTL is never taken over, so only a lease that is almost expired needs the aside path.
 */
const REPLACE_IN_PLACE_MS = LEASE_TTL_MS - 1_000;

/**
 * Moves the refresh time forward. Returns false when the lease is no longer held by `owner`. Throws when the rename of the
 * lease file is refused (see isRefusedRename); the lease file is then unchanged.
 */
export function refreshLease(path: string, owner: LeaseOwner): boolean {
  const current = readLease(path);
  if (!current || current.pid !== owner.pid) return false;
  const now = owner.now();
  const next: LeaseRecord = { pid: owner.pid, refreshedAt: now };
  if (now - current.refreshedAt < REPLACE_IN_PLACE_MS) return replaceLease(path, current, next);
  // An older lease is taken aside first. The lease read above must still be in place then, so a takeover made after the read is not overwritten.
  if (!takeLeaseAside(path, current)) return false;
  return createLease(path, next);
}

/**
 * Replaces a young lease with a rename, so the path never lacks a lease while it is refreshed and acquireLease cannot
 * take it in that moment. The lease is checked again after `next` is built, so a takeover that landed since the read is
 * left in place.
 */
function replaceLease(path: string, expected: LeaseRecord, next: LeaseRecord): boolean {
  if (!sameRecord(readLease(path), expected)) return false;
  const staged = stagePath(path);
  writeFileSync(staged, JSON.stringify(next), { mode: 0o600 });
  try {
    renameSync(staged, path);
    return true;
  } finally {
    rmSync(staged, { force: true });
  }
}

export function releaseLease(path: string, owner: LeaseOwner): void {
  if (readLease(path)?.pid === owner.pid) rmSync(path, { force: true });
}

/** True when `owner` holds the lease at `path`, whatever its refresh time. */
export function holdsLease(path: string, owner: LeaseOwner): boolean {
  return readLease(path)?.pid === owner.pid;
}

/**
 * Refreshes the lease every LEASE_REFRESH_MS (unref) until the returned function is called, so an operation longer than
 * LEASE_TTL_MS keeps the lease. A failed refresh is retried by the next tick.
 */
export function startLeaseKeepAlive(path: string, owner: LeaseOwner): () => void {
  const timer = setInterval(() => {
    try {
      refreshLease(path, owner);
    } catch {
      // the next tick retries
    }
  }, LEASE_REFRESH_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Removes a lease that was stale when it was read. The lease is renamed away first, so a fresh lease that another
 * session wrote after that read is put back instead of being removed.
 */
function removeStaleLease(path: string, stale: LeaseRecord | null): void {
  try {
    takeLeaseAside(path, stale);
  } catch (error) {
    if (!isRefusedRename(error)) throw error;
    // The stale lease stays in place, so acquireLease reports the source as held elsewhere instead of failing to start.
    console.error(`[omc-channel] cannot take aside the stale lease ${path}: ${(error as Error).message}`);
  }
}

/**
 * Takes the lease at `path` aside and deletes it when it is still `expected`. Otherwise the lease goes back in place,
 * unless another session has written the path since, and this returns false.
 */
function takeLeaseAside(path: string, expected: LeaseRecord | null): boolean {
  const moved = stagePath(path);
  try {
    renameSync(path, moved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; // gone already
    throw error;
  }
  if (sameRecord(readLease(moved), expected)) {
    rmSync(moved, { force: true });
    return true;
  }
  try {
    linkSync(moved, path); // back in place, unless another session has written the path since
  } catch {
    // the path is taken again: that lease is the live one
  }
  rmSync(moved, { force: true });
  return false;
}

function sameRecord(a: LeaseRecord | null, b: LeaseRecord | null): boolean {
  if (a === null || b === null) return a === b;
  return a.pid === b.pid && a.refreshedAt === b.refreshedAt;
}

function isLive(record: LeaseRecord, owner: LeaseOwner): boolean {
  return owner.isAlive(record.pid) && owner.now() - record.refreshedAt < LEASE_TTL_MS;
}

function createLease(path: string, record: LeaseRecord): boolean {
  const staged = stagePath(path);
  writeFileSync(staged, JSON.stringify(record), { mode: 0o600 });
  try {
    linkSync(staged, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    rmSync(staged, { force: true });
  }
}

function readLease(path: string): LeaseRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const { pid, refreshedAt } = raw as Partial<LeaseRecord>;
  return typeof pid === 'number' && typeof refreshedAt === 'number' ? { pid, refreshedAt } : null;
}

function stagePath(path: string): string {
  return `${path}.${randomUUID()}.tmp`;
}
