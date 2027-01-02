// The Git hooks that an unfinished shutdown of an owner knew. A later scan can miss one: it can have left the team paths, or cleared its
// marker. The next shutdown can be another process, so they are kept in a file beside the other records that outlive the team's state.
import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';

import { atomicWriteJson } from './fs-utils.js';
import type { OwnerGroupMember } from './runtime-owner-fenced-hooks.js';
import { readLinuxBootId } from './scale-up-descendants.js';
import { assertTeamStatePathSafeSync, canonicalTeamStatePath, TeamPaths } from './state-paths.js';

/** Hooks by PID. */
export type KnownHooks = Map<number, OwnerGroupMember>;

export interface UnfinishedHooks {
  /** Throws if the record cannot be read: nobody knows then what still runs. */
  read: () => KnownHooks;
  /** Adds these to the record. Throws if that fails. */
  add: (hooks: Iterable<OwnerGroupMember>) => void;
  clear: () => void;
}

const isOptional = (value: unknown, type: 'string' | 'boolean'): boolean => value === undefined || typeof value === type;

/** Checked by hand: the plugin loads this code without node_modules, so it cannot import zod. */
function isMember(value: unknown): value is OwnerGroupMember {
  if (typeof value !== 'object' || value === null) return false;
  const member = value as Record<keyof OwnerGroupMember, unknown>;
  return Number.isSafeInteger(member.pid) && (member.pid as number) > 1 && Number.isSafeInteger(member.session) && Number.isSafeInteger(member.startTicks)
    && typeof member.hookMarker === 'string' && isOptional(member.startedByGit, 'boolean') && isOptional(member.onlyGitAboveShowsIt, 'boolean')
    && isOptional(member.startIdentity, 'string');
}

/** The boot that the start ticks count from. A start identity on macOS is a time, which no reboot repeats. */
function currentBoot(): string | null {
  if (process.platform !== 'linux') return null;
  const boot = readLinuxBootId();
  if (!boot) throw new Error('The boot id cannot be read');
  return boot;
}

/** The record for this owner. Without a team path or an instance there is none, and no scan finds a hook then either. */
export function unfinishedHooksOf(pid: number, processStartedAt: string, teamPaths: readonly string[], instanceId: string | undefined): UnfinishedHooks {
  // The first path is the working directory of the team, see ownerTeamTreePaths().
  const cwd = teamPaths[0];
  if (cwd === undefined || !instanceId) return { read: () => new Map(), add: () => {}, clear: () => {} };
  const key = createHash('sha256').update(JSON.stringify([instanceId, pid, processStartedAt])).digest('hex');
  const path = canonicalTeamStatePath(cwd, TeamPaths.unfinishedHooks(key));
  const read = (): KnownHooks => {
    assertTeamStatePathSafeSync(cwd, path);
    let content: string;
    try {
      content = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw error;
    }
    const record = JSON.parse(content) as { boot?: unknown; hooks?: unknown } | null;
    if (!Array.isArray(record?.hooks) || !record.hooks.every(isMember)) throw new Error('The record of unfinished hooks is invalid');
    // No process of an earlier boot runs, and its start ticks can be those of another one now.
    return new Map(record.boot === currentBoot() ? record.hooks.map((member) => [member.pid, member]) : []);
  };
  return {
    read,
    add: (hooks) => {
      const known = read();
      const before = JSON.stringify(Array.from(known.values()));
      for (const member of hooks) known.set(member.pid, member);
      const all = Array.from(known.values());
      if (JSON.stringify(all) !== before) atomicWriteJson(path, { boot: currentBoot(), hooks: all });
    },
    clear: () => {
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
  };
}
