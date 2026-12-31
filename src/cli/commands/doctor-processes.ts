/**
 * `omc doctor processes`: lists the child processes OMC recorded (council seats, language servers, and omc ask and omc infer model run calls under a Claude session) and their state.
 *
 * `--stop <pid>` signals one record, and only when all of these hold at the moment of stopping:
 *   - exactly one record that is not gone has that pid (a gone record names no live process);
 *   - the record is an orphan (alive, and the process that registered it is gone);
 *   - its start identity still matches, re-read just before the signal.
 * Any doubt is a refusal with exit code 1. There is no stop-all. Windows is list-only.
 *
 * Recording is on only with OMC_PROCESS_REGISTRY=1; records written earlier are listed either way.
 */

import { readFileSync } from 'node:fs';
import {
  groupAlive,
  listOwned,
  processRegistryEnabled,
  unregisterOwned,
  type OwnedProcess,
} from '../../../scripts/lib/owned-processes.mjs';
import {
  captureOwnedProcessGroup,
  getProcessStartIdentity,
  isProcessAlive,
  terminateOwnedProcessGroup,
  terminateOwnedProcessTree,
} from '../../platform/process-utils.js';

export interface DoctorProcessesOptions {
  json?: boolean;
  /** The pid of one record to stop, exactly as typed. */
  stop?: string;
}

export interface StopResult {
  pid: string;
  outcome: 'signalled' | 'already-ended' | 'refused';
  reason: string;
}

const STOP_DEADLINE_MS = 5000;
const ENDED_POLL_MS = 100;
const PID_TEXT = /^[1-9]\d*$/;
const GROUP_MEMBERS_KEPT = 'the group leader has ended, but other members of its process group are still running; OMC does not stop them';

function refusal(pid: string, reason: string): StopResult {
  return { pid, outcome: 'refused', reason };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * True when the pid no longer runs: gone, or on Linux a dead (X) process or a zombie (Z) with no other thread left.
 * A zombie whose leader thread ended while another thread still runs (num_threads above 1) is still running.
 */
function hasEnded(pid: number): boolean {
  if (!isProcessAlive(pid)) return true;
  if (process.platform !== 'linux') return false;
  try {
    // The command name may contain ') '; the fields follow the closing ')' at the last such delimiter.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    const fields = close === -1 ? [] : stat.slice(close + 1).trimStart().split(' ');
    // num_threads is stat field 20: index 17 here, since the state is index 0.
    if (fields[0] === 'X') return true;
    return fields[0] === 'Z' && !(Number(fields[17]) > 1);
  } catch {
    return true;
  }
}

/** Waits until the leader has ended and, for a group record, no member of its group is left, or the deadline passes. */
async function waitForEnd(pid: number, group: boolean): Promise<void> {
  const until = Date.now() + STOP_DEADLINE_MS;
  while (!hasEnded(pid) || (group && groupAlive(pid))) {
    if (Date.now() >= until) return;
    await sleep(ENDED_POLL_MS);
  }
}

/** The record is still an orphan with the same id and pid now, so its start identity matches at this moment. */
function stillOrphan(record: OwnedProcess): boolean {
  return listOwned().processes.some((p) => p.id === record.id && p.pid === record.pid && p.state === 'orphan');
}

async function stopRecord(text: string): Promise<StopResult> {
  // A signal to pid 1 or below reaches other processes (kill(-1) reaches every process of the user), so none is stopped.
  if (Number(text) <= 1) return refusal(text, 'pid 1 and below are never stopped');
  if (process.platform === 'win32') return refusal(text, 'Windows is list-only; nothing is stopped here');
  if (!PID_TEXT.test(text)) return refusal(text, '--stop takes one pid; stopping several processes is not offered');
  const pid = Number(text);

  const records = listOwned().processes.filter((p) => p.pid === pid);
  const matches = records.filter((p) => p.state !== 'gone');
  if (matches.length === 0) {
    const reason = records.length > 0
      ? 'the record with this pid is gone: the process it names has ended, so nothing is signalled'
      : 'no recorded process has this pid';
    return refusal(text, reason);
  }
  if (matches.length > 1) return refusal(text, 'more than one record has this pid; refusing to choose');
  const [record] = matches;
  if (record.state !== 'orphan') {
    return refusal(text, `the record is ${record.state}; only an orphan record is stopped`);
  }
  // A leader that has ended with no thread left (a zombie) is not signalled again: the record is dropped instead.
  if (hasEnded(pid)) {
    if (record.group && groupAlive(pid)) return refusal(text, GROUP_MEMBERS_KEPT);
    unregisterOwned({ id: record.id, pid, group: record.group });
    return { pid: text, outcome: 'already-ended', reason: 'the process had already ended' };
  }

  const deadlineAt = new Date(Date.now() + STOP_DEADLINE_MS).toISOString();
  let outcome: string;
  if (record.group) {
    const captured = captureOwnedProcessGroup(pid);
    if (!captured) {
      // The leader has ended and its group still has members: they are not stopped, and the refusal says so.
      if (hasEnded(pid) && groupAlive(pid)) {
        return refusal(text, GROUP_MEMBERS_KEPT);
      }
      return refusal(text, 'the start identity or process group cannot be read now');
    }
    // A council seat leads its own group. Any other group would be the group of unrelated processes, so it is never signalled.
    if (captured.processGroupId !== pid) return refusal(text, 'the process does not lead its own process group');
    if (!stillOrphan(record)) return refusal(text, 'the record changed before the stop; nothing was signalled');
    outcome = await terminateOwnedProcessGroup({
      pid,
      expectedStartIdentity: captured.processStartIdentity,
      processGroupId: captured.processGroupId,
      deadlineAt,
    });
  } else {
    const identity = await getProcessStartIdentity(pid, Date.parse(deadlineAt));
    if (identity === null) return refusal(text, 'the start identity cannot be read now');
    if (!stillOrphan(record)) return refusal(text, 'the record changed before the stop; nothing was signalled');
    outcome = await terminateOwnedProcessTree({ pid, expectedStartIdentity: identity, deadlineAt });
  }

  if (outcome === 'already-dead') {
    unregisterOwned({ id: record.id, pid, group: record.group });
    return { pid: text, outcome: 'already-ended', reason: 'the process had already ended' };
  }
  if (outcome !== 'terminated') return refusal(text, `the stop was refused: ${outcome}`);

  await waitForEnd(pid, record.group);
  // unregisterOwned keeps a group record while the group has members, so the record outlives a leader that ended first.
  if (hasEnded(pid)) unregisterOwned({ id: record.id, pid, group: record.group });
  let reason = 'SIGTERM sent; the process has not ended yet';
  if (hasEnded(pid)) {
    reason = record.group && groupAlive(pid)
      ? 'SIGTERM sent; the process has ended, but other members of its process group are still running'
      : 'SIGTERM sent; the process has ended';
  }
  return { pid: text, outcome: 'signalled', reason };
}

function printStop(result: StopResult, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  console.log(`pid ${result.pid}: ${result.outcome}. ${result.reason}.`);
}

function printList(recording: boolean, processes: OwnedProcess[], notes: string[], json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ recording, platform: process.platform, processes, notes }));
    return;
  }
  if (!recording) {
    console.log('Recording is off: set OMC_PROCESS_REGISTRY=1 to record new processes. Records written earlier are listed.');
  }
  if (process.platform === 'win32') console.log('Windows: listing only; --stop is refused here.');
  if (processes.length === 0) {
    console.log('No recorded processes.');
  } else {
    console.log('pid\tparent\tkind\tgroup\tstate\tcreated');
    for (const p of processes) {
      console.log(`${p.pid}\t${p.parentPid}\t${p.kind}\t${p.group ? 'yes' : 'no'}\t${p.state}\t${p.createdAt}`);
    }
  }
  for (const note of notes) console.log(`note: ${note}`);
}

/** Runs `omc doctor processes`; returns the exit code. Exit 1 only when a requested stop is refused. */
export async function doctorProcessesCommand(options: DoctorProcessesOptions = {}): Promise<number> {
  const json = options.json ?? false;
  if (options.stop !== undefined) {
    const result = await stopRecord(options.stop);
    printStop(result, json);
    return result.outcome === 'refused' ? 1 : 0;
  }
  const { processes, notes } = listOwned();
  printList(processRegistryEnabled(process.env), processes, notes, json);
  return 0;
}
