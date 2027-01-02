// Stops hooks before a shutdown ends them. A hook could start a child between the last look at it and its end, and with the hook gone nothing
// would show whose that child is. A stopped one starts nothing, so a look at it then finds all of its children.
import { darwinGitOrBelow, darwinHookDescendants, darwinStartOf, killOwnerDarwinFencedHooks, readDarwinProcessListing, runningDarwinHooks } from './runtime-owner-darwin-fenced-hooks.js';
import { hookDescendants, isGitOrBelow, killOwnerFencedHooks, runningHooks, type OwnerGroupMember } from './runtime-owner-fenced-hooks.js';
import { readLinuxProcStat, RESIDENT_RUNTIME_INSTANCE_ENV_KEY } from './scale-up-descendants.js';
import { observeProcessIdentity } from './team-owner-epoch.js';

/** A process that waits for a device stops only later. It is ended without that then. */
const STOP_WAIT_MS = 1_000;

const signalHook = (hook: OwnerGroupMember, signal: 'SIGSTOP' | 'SIGCONT'): ReturnType<typeof killOwnerFencedHooks> => (
  process.platform === 'darwin' ? killOwnerDarwinFencedHooks([hook], signal) : killOwnerFencedHooks([hook], signal)
);

/**
 * The ones among these processes that can outlive the signal to the owner's group: the hooks that left the session, and those that only left
 * the group. The latter need no marker, as the session shows whose they are. Throws when the start of one cannot be read.
 */
export function hooksOutsideGroup(members: readonly OwnerGroupMember[], instanceId: string | undefined): OwnerGroupMember[] {
  return members.flatMap((member) => {
    if (member.hookMarker !== undefined) return [member];
    if (!member.leftGroup) return [];
    const hook = { pid: member.pid, session: member.session, startTicks: member.startTicks, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${instanceId ?? ''}`, startedByGit: false };
    if (process.platform !== 'darwin') return [hook];
    const startIdentity = darwinStartOf(member.pid);
    return startIdentity === null ? [] : [{ ...hook, startIdentity }];
  });
}

/** Whether none of these runs: each one is stopped or has ended. */
function haveStopped(hooks: readonly OwnerGroupMember[]): boolean {
  if (process.platform === 'darwin') {
    const entries = readDarwinProcessListing()?.entries;
    return entries !== undefined && hooks.every(({ pid }) => /^[TZX]/.test(entries.get(pid)?.stat ?? 'X'));
  }
  return hooks.every(({ pid }) => /^[TtZX]$/.test(readLinuxProcStat(pid)?.state ?? 'X'));
}

/**
 * Stops the hooks among `known` that a shutdown may end, and the children they turn out to have, which `remember` adds to `known`. The ones
 * that were stopped are added to `stopped`, also if this fails. False when a hook cannot be judged or stopped, or a child cannot be recorded.
 * One in a terminal is not stopped, so it could start a child and end itself unseen: false too.
 */
export async function stopHooks(
  known: ReadonlyMap<number, OwnerGroupMember>, remember: (members: readonly OwnerGroupMember[]) => boolean, stopped: Map<number, OwnerGroupMember>,
): Promise<boolean> {
  try {
    for (;;) {
      const hooks = Array.from(known.values());
      const running = process.platform === 'darwin' ? runningDarwinHooks(hooks) : runningHooks(hooks);
      if (running === 'unknown' || running.held.length > 0) return false;
      const fresh = running.toEnd.filter(({ pid }) => !stopped.has(pid));
      if (fresh.length === 0) return true;
      for (const hook of fresh) {
        if (signalHook(hook, 'SIGSTOP') === 'unknown') return false;
        stopped.set(hook.pid, hook);
      }
      const until = Date.now() + STOP_WAIT_MS;
      while (!haveStopped(fresh) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 2));
      if (!remember(process.platform === 'darwin' ? darwinHookDescendants(hooks) : hookDescendants(hooks))) return false;
    }
  } catch {
    return false;
  }
}

/** Whether another process has the PID of the owner by now, so that the group with that number is not the owner's. Undefined when nobody can tell. */
export function isOwnerPidReused(pid: number, serviceOwnerStartedAt: string | undefined): boolean | undefined {
  const observed = observeProcessIdentity({ pid, process_started_at: serviceOwnerStartedAt ?? '' });
  if (observed !== 'dead') return observed === 'matching' ? false : undefined;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Nothing has the PID. Its group can still run.
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? false : undefined;
  }
}

/**
 * Stops the owner's process group before it is ended, and returns what its Git processes and hooks started outside it. Such a process can have
 * left the session and have no marker, so nothing shows whose it is once the group has ended. Stopped, the group starts nothing after this look.
 * `readGroup` lists the living processes of the group and its session, undefined when it cannot.
 */
export async function stopOwnerGroup(
  groupId: number, marker: string, readGroup: () => readonly OwnerGroupMember[] | undefined,
): Promise<OwnerGroupMember[] | 'unknown'> {
  try {
    const until = Date.now() + STOP_WAIT_MS;
    let group: OwnerGroupMember[];
    for (;;) {
      process.kill(-groupId, 'SIGSTOP');
      const members = readGroup();
      if (!members) return 'unknown';
      group = members.filter(({ leftGroup }) => !leftGroup);
      if (haveStopped(group) || Date.now() >= until) break;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    const inGroup = new Set(group.map(({ pid }) => pid));
    const pids = Array.from(inGroup).filter((pid) => pid !== groupId);
    const forGit = new Set(process.platform === 'darwin' ? darwinGitOrBelow(pids, marker) : pids.filter((pid) => isGitOrBelow(pid, marker)));
    const parents = group.filter(({ pid }) => forGit.has(pid)).flatMap((member) => {
      const parent = { ...member, hookMarker: marker, startedByGit: true };
      if (process.platform !== 'darwin') return [parent];
      const startIdentity = darwinStartOf(member.pid);
      return startIdentity === null ? [] : [{ ...parent, startIdentity }];
    });
    return (process.platform === 'darwin' ? darwinHookDescendants(parents) : hookDescendants(parents)).filter(({ pid }) => !inGroup.has(pid));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? [] : 'unknown';
  }
}

/** Lets a group go on that a shutdown stopped and then did not end. */
export function resumeOwnerGroup(groupId: number): void {
  try {
    process.kill(-groupId, 'SIGCONT');
  } catch {
    // It has ended.
  }
}

/** Lets the hooks go on that a shutdown stopped and then did not end. */
export function resumeHooks(stopped: ReadonlyMap<number, OwnerGroupMember>): void {
  for (const hook of stopped.values()) signalHook(hook, 'SIGCONT');
}
