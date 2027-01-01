/**
 * `omc doctor processes`: lists the child processes OMC recorded (council seats, language servers, and omc ask and omc infer model run calls under a Claude session) and their state.
 *
 * `--stop <pid>` signals one record, and only when all of these hold at the moment of stopping:
 *   - exactly one record that is not gone has that pid (a gone record names no live process);
 *   - the record is an orphan (alive, and the process that registered it is gone);
 *   - its start identity still matches, re-read just before the signal.
 * Any doubt is a refusal with exit code 1. There is no stop-all. Windows is list-only.
 *
 * An ask or infer record stops its process and every process below it in the process table, so the provider it started stops too.
 * Strict stops (used unattended) also repeat assessOwned just before the signal and signal only when it says stoppable.
 * Orphan records and the leftovers of the abandoned-leftover state are listed under the `Abandoned` heading.
 *
 * Recording is on only with OMC_PROCESS_REGISTRY=1; records written earlier are listed either way.
 */

import { assessOwned } from '../../features/abandoned/assess.js';
import { readAbandonedState, type AbandonedItem } from '../../features/abandoned/state.js';
import {
  groupAlive,
  listOwned,
  processRegistryEnabled,
  unregisterOwned,
  type OwnedProcess,
} from '../../../scripts/lib/owned-processes.mjs';
import { readProcessTable, type ProcessRow } from '../../platform/process-table.js';
import {
  captureOwnedProcessGroup,
  getProcessStartIdentity,
  hasProcessEnded,
  terminateOwnedProcessGroup,
  terminateOwnedProcessTree,
} from '../../platform/process-utils.js';
import { currentStrictProcessStartIdentity } from '../../team/team-owner-epoch.js';
import { terminatePaneProcessTree } from '../../team/tmux-session.js';

export interface DoctorProcessesOptions {
  json?: boolean;
  /** The pid of one record to stop, exactly as typed. */
  stop?: string;
}

export interface StopResult {
  pid: string;
  outcome: 'signalled' | 'already-ended' | 'refused';
  reason: string;
  /** True once the process has ended; for a group record, also once no member of its group is left. */
  ended: boolean;
}

const STOP_DEADLINE_MS = 5000;
const ENDED_POLL_MS = 100;
const PID_TEXT = /^[1-9]\d*$/;
const GROUP_MEMBERS_KEPT = 'the group leader has ended, but other members of its process group are still running; OMC does not stop them';
// The kinds whose process runs a provider as its child: the whole tree below the process is stopped with it.
const TREE_KINDS = new Set<string>(['ask', 'infer']);

function refusal(pid: string, reason: string): StopResult {
  return { pid, outcome: 'refused', reason, ended: false };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The deadline of one signal, counted from now: call it after the assessment, just before the signal. */
function stopDeadline(): string {
  return new Date(Date.now() + STOP_DEADLINE_MS).toISOString();
}

/** Waits until the leader has ended and, for a group record, no member of its group is left, or the deadline passes. */
async function waitForEnd(pid: number, group: boolean): Promise<void> {
  const until = Date.now() + STOP_DEADLINE_MS;
  while (!hasProcessEnded(pid) || (group && groupAlive(pid))) {
    if (Date.now() >= until) return;
    await sleep(ENDED_POLL_MS);
  }
}

/** The record is still an orphan with the same id and pid now, so its start identity matches at this moment. */
function stillOrphan(record: OwnedProcess): boolean {
  return listOwned().processes.some((p) => p.id === record.id && p.pid === record.pid && p.state === 'orphan');
}

/**
 * Why the record may not be signalled now, or null when it may. A manual stop re-checks that the record is still an orphan. A strict
 * stop repeats assessOwned on a fresh read of the registry, and signals only a process that the assessment calls stoppable.
 */
async function refusalBeforeSignal(record: OwnedProcess, strict: boolean): Promise<string | null> {
  if (!strict) return stillOrphan(record) ? null : 'the record changed before the stop; nothing was signalled';
  const current = listOwned().processes.find((p) => p.id === record.id);
  const assessment = current === undefined ? 'gone' : await assessOwned(current);
  return assessment === 'stoppable' ? null : `the process is not stoppable now (${assessment}); nothing was signalled`;
}

/** The process and every process below it in the table, breadth first from the process, so the process comes first. */
function treeFrom(table: ReadonlyMap<number, ProcessRow>, root: number): number[] {
  const children = new Map<number, number[]>();
  for (const row of table.values()) {
    const siblings = children.get(row.ppid) ?? [];
    siblings.push(row.pid);
    children.set(row.ppid, siblings);
  }
  const members = [root];
  const seen = new Set<number>(members);
  for (const member of members) {
    for (const child of children.get(member) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      members.push(child);
    }
  }
  return members;
}

/**
 * The members that are kept: the root, and every member whose parent is the same in the second read and is itself kept, so each kept
 * member has an unbroken chain of kept parents up to the root. A PID reused between the two reads has another parent and is left out.
 */
function keptMembers(
  root: number,
  members: readonly number[],
  first: ReadonlyMap<number, ProcessRow>,
  second: ReadonlyMap<number, ProcessRow>,
): number[] {
  const kept: number[] = [];
  const keptSet = new Set<number>();
  for (const member of members) {
    const before = first.get(member);
    const after = second.get(member);
    if (before === undefined || after === undefined || after.ppid !== before.ppid) continue;
    if (member !== root && !keptSet.has(before.ppid)) continue;
    keptSet.add(member);
    kept.push(member);
  }
  return kept;
}

/**
 * Stops an ask or infer record: its process and every process below it, its provider included. The members are read from the process
 * table, their start identities are read, and the table is read again; only members whose parent did not change are signalled, deepest
 * first (SIGTERM, then SIGKILL for those that stay).
 */
async function stopTree(record: OwnedProcess, root: number, strict: boolean): Promise<StopResult> {
  const text = String(root);
  const first = await readProcessTable();
  if (first === null || !first.has(root)) return refusal(text, 'the process table cannot be read now; nothing is signalled');
  const members = treeFrom(first, root);
  const identities = new Map<number, string | null>();
  for (const member of members) identities.set(member, currentStrictProcessStartIdentity(member));
  const second = await readProcessTable();
  if (second === null) return refusal(text, 'the process table cannot be read now; nothing is signalled');
  const kept = keptMembers(root, members, first, second);
  if (!kept.includes(root)) return refusal(text, 'the process tree changed while it was read; nothing was signalled');
  const stop = await refusalBeforeSignal(record, strict);
  if (stop !== null) return refusal(text, stop);
  const result = await terminatePaneProcessTree({ panePid: 0, pids: kept, startIdentities: identities });
  if (hasProcessEnded(root)) unregisterOwned({ id: record.id, pid: root, group: record.group });
  if (result.outcome === 'exited') {
    return {
      pid: text,
      outcome: 'signalled',
      reason: 'SIGTERM sent; the process and the processes it started have ended',
      ended: true,
    };
  }
  return {
    pid: text,
    outcome: 'signalled',
    reason: `SIGTERM sent; these processes may still be running: ${result.survivors.join(', ')}`,
    ended: false,
  };
}

/** Stops one record by its pid. A strict stop also repeats the assessment just before the signal. */
export async function stopOwnedRecord(pid: string, options: { strict?: boolean } = {}): Promise<StopResult> {
  const strict = options.strict === true;
  // A signal to pid 1 or below reaches other processes (kill(-1) reaches every process of the user), so none is stopped.
  if (Number(pid) <= 1) return refusal(pid, 'pid 1 and below are never stopped');
  if (process.platform === 'win32') return refusal(pid, 'Windows is list-only; nothing is stopped here');
  if (!PID_TEXT.test(pid)) return refusal(pid, '--stop takes one pid; stopping several processes is not offered');
  const target = Number(pid);

  const records = listOwned().processes.filter((p) => p.pid === target);
  const matches = records.filter((p) => p.state !== 'gone');
  if (matches.length === 0) {
    const reason = records.length > 0
      ? 'the record with this pid is gone: the process it names has ended, so nothing is signalled'
      : 'no recorded process has this pid';
    return refusal(pid, reason);
  }
  if (matches.length > 1) return refusal(pid, 'more than one record has this pid; refusing to choose');
  const [record] = matches;
  if (record.state !== 'orphan') {
    return refusal(pid, `the record is ${record.state}; only an orphan record is stopped`);
  }
  // A leader that has ended with no thread left (a zombie) is not signalled again: the record is dropped instead.
  if (hasProcessEnded(target)) {
    if (record.group && groupAlive(target)) return refusal(pid, GROUP_MEMBERS_KEPT);
    unregisterOwned({ id: record.id, pid: target, group: record.group });
    return { pid, outcome: 'already-ended', reason: 'the process had already ended', ended: true };
  }

  if (TREE_KINDS.has(record.kind)) return stopTree(record, target, strict);

  let outcome: string;
  if (record.group) {
    const captured = captureOwnedProcessGroup(target);
    if (!captured) {
      // The leader has ended and its group still has members: they are not stopped, and the refusal says so.
      if (hasProcessEnded(target) && groupAlive(target)) {
        return refusal(pid, GROUP_MEMBERS_KEPT);
      }
      return refusal(pid, 'the start identity or process group cannot be read now');
    }
    // A council seat leads its own group. Any other group would be the group of unrelated processes, so it is never signalled.
    if (captured.processGroupId !== target) return refusal(pid, 'the process does not lead its own process group');
    const stop = await refusalBeforeSignal(record, strict);
    if (stop !== null) return refusal(pid, stop);
    outcome = await terminateOwnedProcessGroup({
      pid: target,
      expectedStartIdentity: captured.processStartIdentity,
      processGroupId: captured.processGroupId,
      deadlineAt: stopDeadline(),
    });
  } else {
    const identity = await getProcessStartIdentity(target, Date.now() + STOP_DEADLINE_MS);
    if (identity === null) return refusal(pid, 'the start identity cannot be read now');
    const stop = await refusalBeforeSignal(record, strict);
    if (stop !== null) return refusal(pid, stop);
    outcome = await terminateOwnedProcessTree({ pid: target, expectedStartIdentity: identity, deadlineAt: stopDeadline() });
  }

  if (outcome === 'already-dead') {
    unregisterOwned({ id: record.id, pid: target, group: record.group });
    return { pid, outcome: 'already-ended', reason: 'the process had already ended', ended: true };
  }
  if (outcome !== 'terminated') return refusal(pid, `the stop was refused: ${outcome}`);

  await waitForEnd(target, record.group);
  // unregisterOwned keeps a group record while the group has members, so the record outlives a leader that ended first.
  if (hasProcessEnded(target)) unregisterOwned({ id: record.id, pid: target, group: record.group });
  const leaderEnded = hasProcessEnded(target);
  const ended = leaderEnded && !(record.group && groupAlive(target));
  let reason = 'SIGTERM sent; the process has not ended yet';
  if (ended) {
    reason = 'SIGTERM sent; the process has ended';
  } else if (leaderEnded) {
    reason = 'SIGTERM sent; the process has ended, but other members of its process group are still running';
  }
  return { pid, outcome: 'signalled', reason, ended };
}

function printStop(result: StopResult, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  console.log(`pid ${result.pid}: ${result.outcome}. ${result.reason}.`);
}

function printRows(processes: OwnedProcess[]): void {
  console.log('pid\tparent\tkind\tgroup\tstate\tcreated');
  for (const p of processes) {
    console.log(`${p.pid}\t${p.parentPid}\t${p.kind}\t${p.group ? 'yes' : 'no'}\t${p.state}\t${p.createdAt}`);
  }
}

function printAbandoned(items: readonly AbandonedItem[]): void {
  console.log('state\tkind\tname\tdirectory\tfirst seen\tevidence');
  for (const item of items) {
    console.log(`${item.state}\t${item.kind}\t${item.name}\t${item.cwd}\t${item.first_seen_at}\t${item.evidence}`);
  }
}

function printList(
  recording: boolean,
  processes: OwnedProcess[],
  abandoned: readonly AbandonedItem[],
  notes: string[],
  json: boolean,
): void {
  if (json) {
    console.log(JSON.stringify({ recording, platform: process.platform, processes, abandoned, notes }));
    return;
  }
  if (!recording) {
    console.log('Recording is off: set OMC_PROCESS_REGISTRY=1 to record new processes. Records written earlier are listed.');
  }
  if (process.platform === 'win32') console.log('Windows: listing only; --stop is refused here.');
  if (processes.length === 0 && abandoned.length === 0) {
    console.log('No recorded processes.');
  } else {
    const running = processes.filter((p) => p.state !== 'orphan');
    const orphans = processes.filter((p) => p.state === 'orphan');
    if (running.length > 0) printRows(running);
    if (orphans.length > 0 || abandoned.length > 0) console.log('Abandoned');
    if (orphans.length > 0) printRows(orphans);
    if (abandoned.length > 0) printAbandoned(abandoned);
  }
  for (const note of notes) console.log(`note: ${note}`);
}

/** Runs `omc doctor processes`; returns the exit code. Exit 1 only when a requested stop is refused. */
export async function doctorProcessesCommand(options: DoctorProcessesOptions = {}): Promise<number> {
  const json = options.json ?? false;
  if (options.stop !== undefined) {
    const result = await stopOwnedRecord(options.stop);
    printStop(result, json);
    return result.outcome === 'refused' ? 1 : 0;
  }
  const { processes, notes } = listOwned();
  printList(processRegistryEnabled(process.env), processes, readAbandonedState().items, notes, json);
  return 0;
}
