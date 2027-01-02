// The Git hooks, or on Windows the processes, that an unfinished shutdown of an owner knew. A later scan can miss one: it can have left the team paths, or cleared its
// marker. The next shutdown can be another process, so they are kept in a file beside the other records that outlive the team's state.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';

import { withFileLockSync } from '../lib/file-lock.js';
import { atomicWriteJson } from './fs-utils.js';
import type { OwnerGroupMember } from './runtime-owner-fenced-hooks.js';
import { readLinuxBootId } from './scale-up-descendants.js';
import { assertTeamStatePathSafeSync, canonicalTeamStatePath, TeamPaths } from './state-paths.js';

/** Hooks by PID. */
export type KnownHooks = Map<number, OwnerGroupMember>;

const isOptional = (value: unknown, type: 'string' | 'boolean'): boolean => value === undefined || typeof value === type;

/** Checked by hand: the plugin loads this code without node_modules, so it cannot import zod. */
function isMember(value: unknown): value is OwnerGroupMember {
  if (typeof value !== 'object' || value === null) return false;
  const member = value as Record<keyof OwnerGroupMember, unknown>;
  return Number.isSafeInteger(member.pid) && (member.pid as number) > 1 && Number.isSafeInteger(member.session) && Number.isSafeInteger(member.startTicks)
    && typeof member.hookMarker === 'string' && isOptional(member.startedByGit, 'boolean')
    && isOptional(member.startIdentity, 'string');
}

/** The boot that the start ticks count from. A start identity elsewhere is a time, which no reboot repeats. */
function currentBoot(): string | null {
  if (process.platform !== 'linux') return null;
  const boot = readLinuxBootId();
  if (!boot) throw new Error('The boot id cannot be read');
  return boot;
}

/** What a record holds of one owner: these entries, each under its key. */
interface UnfinishedRecord<Key, Entry> {
  /** Throws if the record cannot be read: nobody knows then what still runs. */
  read: () => Map<Key, Entry>;
  /** Adds these to the record, also while other processes add theirs. Throws if that fails. */
  add: (entries: Iterable<Entry>) => void;
  /** Takes out these, which have ended, and returns what is left: another process can have added more. Throws if that fails. */
  remove: (ended: Iterable<Entry>) => Map<Key, Entry>;
}

/** A writer needs the lock for some milliseconds. That of a writer that has ended is taken over at once. */
const RECORD_LOCK = { timeoutMs: 2_000, retryDelayMs: 5, staleLockMs: 0, incompleteGraceMs: 30_000 };

/** The record for this owner. Without a team path or an instance there is none. */
function recordOf<Key, Entry>(
  field: 'hooks' | 'processes', owner: { pid: number; processStartedAt: string; teamPaths: readonly string[]; instanceId: string | undefined },
  isEntry: (value: unknown) => value is Entry, keyOf: (entry: Entry) => Key,
): UnfinishedRecord<Key, Entry> {
  // The first path is the working directory of the team, see ownerTeamTreePaths().
  const cwd = owner.teamPaths[0];
  if (cwd === undefined || !owner.instanceId) return { read: () => new Map(), add: () => {}, remove: () => new Map() };
  const key = createHash('sha256').update(JSON.stringify([owner.instanceId, owner.pid, owner.processStartedAt])).digest('hex');
  const path = canonicalTeamStatePath(cwd, TeamPaths.unfinishedHooks(key));
  const read = (): Map<Key, Entry> => {
    assertTeamStatePathSafeSync(cwd, path);
    let content: string;
    try {
      content = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw error;
    }
    const record = JSON.parse(content) as Record<string, unknown> | null;
    const entries = record?.[field];
    if (!Array.isArray(entries) || !entries.every(isEntry)) throw new Error(`The record of unfinished ${field} is invalid`);
    // No process of an earlier boot runs, and its start ticks can be those of another one now.
    return new Map(record!.boot === currentBoot() ? entries.map((entry) => [keyOf(entry), entry]) : []);
  };
  const isIn = (known: Map<Key, Entry>, entry: Entry): boolean => JSON.stringify(known.get(keyOf(entry))) === JSON.stringify(entry);
  return {
    read,
    add: (entries) => {
      const added = Array.from(entries);
      const before = read();
      if (added.every((entry) => isIn(before, entry))) return;
      withFileLockSync(`${path}.lock`, () => {
        const known = read();
        for (const entry of added) known.set(keyOf(entry), entry);
        atomicWriteJson(path, { boot: currentBoot(), [field]: Array.from(known.values()) });
      }, RECORD_LOCK);
    },
    remove: (ended) => {
      // Without a record, a lock is that of a process that adds the first entries. It is asked first: that process can end its work in between.
      if (!existsSync(`${path}.lock`) && !existsSync(path)) return new Map();
      return withFileLockSync(`${path}.lock`, () => {
        const known = read();
        for (const entry of ended) if (isIn(known, entry)) known.delete(keyOf(entry));
        if (known.size > 0) atomicWriteJson(path, { boot: currentBoot(), [field]: Array.from(known.values()) });
        else if (existsSync(path)) unlinkSync(path);
        return known;
      }, RECORD_LOCK);
    },
  };
}

/** The hooks of this owner. Without a team path or an instance no scan finds one either. */
export function unfinishedHooksOf(
  pid: number, processStartedAt: string, teamPaths: readonly string[], instanceId: string | undefined,
): UnfinishedRecord<number, OwnerGroupMember> {
  return recordOf('hooks', { pid, processStartedAt, teamPaths, instanceId }, isMember, (member) => member.pid);
}

/** A process on Windows as `pid:startTicks`. The ticks are a date, which no reboot repeats. */
const isIdentity = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d*:[1-9]\d*$/.test(value);

/** The processes of this owner on Windows, where a hook has no marker: once its parent has ended, only the record ties it to the owner. */
export function unfinishedProcessesOf(
  pid: number, processStartedAt: string, teamPaths: readonly string[], instanceId: string | undefined,
): UnfinishedRecord<string, string> {
  return recordOf('processes', { pid, processStartedAt, teamPaths, instanceId }, isIdentity, (identity) => identity);
}
