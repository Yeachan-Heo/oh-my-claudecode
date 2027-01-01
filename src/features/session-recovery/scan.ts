/**
 * Read-only scan for sessions a restart or a crash interrupted. A session is listed only with proof that it is not
 * running: its run ledger has a `start` edge with no `end` edge and its mode state for that run is still `active: true`, or its
 * turn was started and not ended (turn.json, written by the UserPromptSubmit and Stop hooks), and
 * its recover record names a claude host process (pid and start time) that is gone, or whose pid now belongs to another
 * process. A session without that proof is not listed: a live session is never reported as interrupted.
 *
 * The kind says what the transcript ends with. The scan never writes. The recovery records come from
 * scripts/lib/session-recover.mjs (written by the hooks).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BOOT_CHANGE_TOLERANCE_SECONDS,
  bootTimeNow,
  globalStateRoot,
  foreignHost,
  hostAlive,
  hostnameNow,
  isSafeSessionId,
  type ProcessInfo,
  processInfo,
  readRecoverRecord,
  recoverIndexPath,
  type RecoverRecord,
  recoverRecordPath,
  sessionDir,
  turnStatePath,
} from '../../../scripts/lib/session-recover.mjs';
import { interruptionOfRecord } from './interruption.js';
import { badField, isString, recordProblem } from './record-check.js';

export type RecoverKind = 'interrupted_turn' | 'interrupted_prompt' | 'degraded_history';
/** boot-changed: the machine restarted after the session was last started. host-exited: its host ended in the same boot. */
export type RecoverReason = 'boot-changed' | 'host-exited';
/** Looks up a process by pid: null when it does not exist. Throws when the process table cannot be read. */
export type ProcessLookup = (pid: number) => ProcessInfo | null;

export interface RecoverCandidate {
  sessionId: string;
  /** The interruption this scan judged (see interruptionOfRecord): the offers key. The record it was read from may change later. */
  interruption: string;
  /** The boot time in the record this scan judged; null when it names none. */
  bootTime: number | null;
  kind: RecoverKind;
  reason: RecoverReason;
  projectRoot: string;
  omcRoot: string;
  cwd: string;
  transcriptPath?: string;
  permissionMode: string | null;
  pluginRoot: string | null;
  configDir: string | null;
}

/** A session that counts only for the age of others. It has no kind: telling it would read the whole transcript, and this session is never listed. */
export type AgeSession = Omit<RecoverCandidate, 'kind'>;

/** A session whose recorded host could not be read this time. It is neither listed as interrupted nor resumed. */
export interface UnknownSession {
  sessionId: string;
  projectRoot: string;
  cwd: string;
}

/** The interrupted sessions (resumable) and the sessions whose host state is unknown. */
export interface SessionScan {
  candidates: RecoverCandidate[];
  unknown: UnknownSession[];
  /**
   * Sessions with a record from before a restart that are not candidates: the host could not be read, or another live Claude process
   * has its pid now. They are never resumed, but their activity counts for the age of the other sessions of their start.
   */
  ageOnly: AgeSession[];
  /** Files that exist but could not be read or parsed, or have a field of the wrong type, each with its error. Sessions can be missing from this scan because of them. */
  unreadable: string[];
}

export interface ScanOptions {
  globalRoot?: string;
  bootTime?: number;
  /**
   * Only these sessions are judged. Any other session is not read at all: neither its record, its host process nor its transcript.
   * Unset: every session with an open start or turn is judged.
   */
  sessionIds?: readonly string[];
  /** Process lookup for the host check; defaults to `ps` (Get-CimInstance on Windows). Tests inject it. */
  processInfo?: ProcessLookup;
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

/** What is wrong with a row of the run ledger. The session is optional: a run outside a session has none. */
function ledgerRowProblem(row: JsonObject): string | undefined {
  if (typeof row.run !== 'string' || !/^[a-z][a-z0-9-]*$/.test(row.run)) return 'run is not a mode name';
  if (row.event !== 'start' && row.event !== 'end') return 'event is not start or end';
  return badField(row, ['sessionId'], isSafeSessionId) && 'sessionId is not a session ID';
}

function indexRowProblem(row: JsonObject): string | undefined {
  const bad = ['projectRoot', 'omcRoot'].find((name) => !isString(row[name]));
  return bad && `${bad} is not a string`;
}

/** Reads the files of one scan. A missing file is normal; any other failure is noted in `unreadable` and gives undefined too. */
class ScanReader {
  readonly unreadable: string[] = [];

  read<T>(path: string, use: (path: string) => T): T | undefined {
    try {
      return use(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') this.unreadable.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /**
   * The rows of a JSONL file. A line that is not a JSON object, such as one a crash cut off, or that has a `problem` is noted; the
   * other rows still count. Checked without zod, which this module must not load.
   */
  rows(path: string, problem: (row: JsonObject) => string | undefined): JsonObject[] {
    const lines = this.read(path, (file) => readFileSync(file, 'utf8'))?.split('\n') ?? [];
    return lines.flatMap((line, index) => {
      if (line.trim() === '') return [];
      let wrong: string | undefined;
      try {
        const row = asObject(JSON.parse(line));
        wrong = row ? problem(row) : 'not a JSON object';
        if (row && !wrong) return [row];
      } catch {
        this.unreadable.push(`${path}: line ${index + 1} is not JSON`);
        return [];
      }
      this.unreadable.push(`${path}: line ${index + 1} is not valid: ${wrong}`);
      return [];
    });
  }

  /** A session record. One with a wrong field is noted, and still judged by its other fields. */
  record(path: string): RecoverRecord | undefined {
    return this.read(path, (file) => {
      const value = asObject(JSON.parse(readFileSync(file, 'utf8')));
      if (!value) throw new Error('not a JSON object');
      const problem = recordProblem(value);
      if (problem) this.unreadable.push(`${path}: not a valid record: ${problem}`);
      return value;
    });
  }

  /**
   * The field of a state file that this scan judges by. One with another value is noted: it does not say that nothing is open.
   * Checked here without zod, which this module must not load.
   */
  field(path: string, name: string, valid: (value: unknown) => boolean, expected: string): unknown {
    return this.read(path, (file) => {
      const value = asObject(JSON.parse(readFileSync(file, 'utf8')));
      if (!value) throw new Error('not a JSON object');
      if (value[name] !== undefined && !valid(value[name])) throw new Error(`not a valid state: ${name} is not ${expected}`);
      return value[name];
    });
  }
}

interface OpenStart {
  sessionId: string;
  run: string;
}

/** Sessions whose latest start edge has no end edge, in ledger order, per run and session. */
function openStarts(reader: ScanReader, omcRoot: string): OpenStart[] {
  const open = new Map<string, OpenStart>();
  for (const { run, sessionId, event } of reader.rows(join(omcRoot, 'state', 'runs', 'ledger.jsonl'), ledgerRowProblem)) {
    if (typeof run !== 'string' || typeof sessionId !== 'string' || !isSafeSessionId(sessionId)) continue;
    const key = `${run}\0${sessionId}`;
    if (event === 'start') open.set(key, { sessionId, run });
    else open.delete(key);
  }
  return [...open.values()];
}

/** The mode state of the session for this run is still active. A mode switched off by a direct write leaves no end edge. */
function modeStillActive(reader: ScanReader, omcRoot: string, open: OpenStart): boolean {
  return reader.field(join(sessionDir(omcRoot, open.sessionId), `${open.run}-state.json`), 'active', (value) => typeof value === 'boolean', 'a boolean') === true;
}

function lastTranscriptRow(path: string | undefined): JsonObject | undefined {
  if (!path || !existsSync(path)) return undefined;
  try {
    const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim().length > 0);
    if (lines.length === 0) return undefined;
    return asObject(JSON.parse(lines[lines.length - 1]));
  } catch {
    return undefined;
  }
}

/** A user row that carries no tool result: the prompt got no answer. */
function isUnansweredPrompt(row: JsonObject): boolean {
  const message = asObject(row.message);
  if (row.type !== 'user' && message?.role !== 'user') return false;
  const content = message?.content;
  return !(Array.isArray(content) && content.some((part) => asObject(part)?.type === 'tool_result'));
}

function classify(transcriptPath: string | undefined): RecoverKind {
  const last = lastTranscriptRow(transcriptPath);
  if (!last) return 'degraded_history';
  return isUnansweredPrompt(last) ? 'interrupted_prompt' : 'interrupted_turn';
}

interface JudgedSession {
  sessionId: string;
  record: RecoverRecord;
  projectRoot: string;
  omcRoot: string;
  /** false: the recorded host is gone; null: it cannot be told; a live host is never judged. */
  alive: boolean | null;
}

/** Names of the session directories of a state root; none when the root has no sessions. */
function sessionDirNames(reader: ScanReader, omcRoot: string): string[] {
  return (reader.read(join(omcRoot, 'state', 'sessions'), (dir) => readdirSync(dir)) ?? []).filter((name) => isSafeSessionId(name));
}

/**
 * The sessions of one state root that may be interrupted: an active mode with an open start edge, or a started turn that no Stop
 * ended. A session whose last turn ended and that has no active mode has neither, so it is never listed. `only`, when set, limits
 * the answer to its sessions; the state of the others is not read.
 */
function openSessions(reader: ScanReader, omcRoot: string, only: ReadonlySet<string> | undefined): string[] {
  const wanted = (sessionId: string): boolean => only === undefined || only.has(sessionId);
  const sessions = new Set<string>();
  for (const open of openStarts(reader, omcRoot)) {
    if (wanted(open.sessionId) && modeStillActive(reader, omcRoot, open)) sessions.add(open.sessionId);
  }
  for (const sessionId of sessionDirNames(reader, omcRoot)) {
    if (!wanted(sessionId)) continue;
    const turn = reader.field(turnStatePath(omcRoot, sessionId), 'state', (value) => value === 'started' || value === 'ended', 'started or ended');
    if (turn === 'started') sessions.add(sessionId);
  }
  return [...sessions];
}

/** Sessions with an open start or turn and a recovery record, in index order, that are not known to be running. */
function judgeSessions(reader: ScanReader, options: ScanOptions): JudgedSession[] {
  const globalRoot = options.globalRoot ?? globalStateRoot();
  const lookup = options.processInfo ?? processInfo;
  const only = options.sessionIds === undefined ? undefined : new Set(options.sessionIds);

  // A session whose host is gone is judged once. A session whose host cannot be read stays open: a later state root may still
  // show its host gone. A state root the index lists again is read once.
  const gone = new Set<string>();
  const readRoots = new Set<string>();
  const judged: JudgedSession[] = [];
  for (const { projectRoot, omcRoot } of reader.rows(recoverIndexPath(globalRoot), indexRowProblem)) {
    if (typeof projectRoot !== 'string' || typeof omcRoot !== 'string' || readRoots.has(omcRoot)) continue;
    readRoots.add(omcRoot);
    for (const sessionId of openSessions(reader, omcRoot, only)) {
      if (gone.has(sessionId)) continue;
      const record = reader.record(recoverRecordPath(omcRoot, sessionId));
      if (!record) continue;
      const alive = hostAlive(record, lookup);
      if (alive === false) gone.add(sessionId);
      judged.push({ sessionId, record, projectRoot, omcRoot, alive });
    }
  }
  return judged;
}

/**
 * A record whose host is unknown this time: it names a host pid and start (the read can fail now), or SessionStart could not read
 * the host when it wrote the record. Unknown is not absent: such a session is neither listed as interrupted nor resumed.
 */
function hostUnknown(record: RecoverRecord): boolean {
  return (typeof record.hostPid === 'number' && typeof record.hostStart === 'string') || record.hostUnreadable === true;
}

/**
 * A record written while the machine id could not be read, on the host it names by host name. Its machine cannot be told apart from
 * another one, so it is unknown here and never resumed, whatever its host says.
 */
function machineUnreadable(record: RecoverRecord): boolean {
  return record.machineIdUnreadable === true && typeof record.hostname === 'string' && record.hostname === hostnameNow();
}

/**
 * The record names a boot time that differs from this one by more than the tolerance: the machine restarted after the session started.
 * A clock step of that size reads the same way; docs/RECOVER.md states the limit.
 */
function restartedSince(record: RecoverRecord, bootTime: number): boolean {
  return typeof record.bootTime === 'number' && Math.abs(bootTime - record.bootTime) > BOOT_CHANGE_TOLERANCE_SECONDS;
}

function unknownOf(session: JudgedSession): UnknownSession {
  return {
    sessionId: session.sessionId,
    projectRoot: session.projectRoot,
    cwd: typeof session.record.cwd === 'string' ? session.record.cwd : session.projectRoot,
  };
}

function ageSessionOf(session: Omit<JudgedSession, 'alive'>, bootTime: number): AgeSession {
  const { record } = session;
  const transcriptPath = typeof record.transcript_path === 'string' ? record.transcript_path : undefined;
  const restarted = restartedSince(record, bootTime);
  return {
    sessionId: session.sessionId,
    interruption: interruptionOfRecord(record),
    bootTime: typeof record.bootTime === 'number' ? record.bootTime : null,
    reason: restarted ? 'boot-changed' : 'host-exited',
    projectRoot: session.projectRoot,
    omcRoot: session.omcRoot,
    cwd: typeof record.cwd === 'string' ? record.cwd : session.projectRoot,
    transcriptPath,
    permissionMode: typeof record.permission_mode === 'string' ? record.permission_mode : null,
    pluginRoot: typeof record.pluginRoot === 'string' ? record.pluginRoot : null,
    configDir: typeof record.configDir === 'string' ? record.configDir : null,
  };
}

function candidateOf(session: Omit<JudgedSession, 'alive'>, bootTime: number): RecoverCandidate {
  const context = ageSessionOf(session, bootTime);
  return { ...context, kind: classify(context.transcriptPath) };
}

/**
 * Interrupted sessions (a gone host) and unknown ones (a host that cannot be read this time). A host of another machine or pid
 * namespace is not judged, so it is neither. A session that is unknown in one place and gone in another is only a candidate.
 */
export function scanSessions(options: ScanOptions = {}): SessionScan {
  const bootTime = options.bootTime ?? bootTimeNow();
  const candidates: RecoverCandidate[] = [];
  const unknown: UnknownSession[] = [];
  const ageOnly: AgeSession[] = [];
  const reader = new ScanReader();
  for (const session of judgeSessions(reader, options)) {
    // A session is listed once, even when more than one state root holds it with a gone host.
    if (candidates.some((candidate) => candidate.sessionId === session.sessionId)) continue;
    if (machineUnreadable(session.record)) {
      if (restartedSince(session.record, bootTime)) ageOnly.push(candidateOf(session, bootTime));
      if (!unknown.some((u) => u.sessionId === session.sessionId)) unknown.push(unknownOf(session));
      continue;
    }
    // A host that could not be read is unknown, unless the machine restarted since: the restart ended that host too.
    const lostAcrossRestart = session.record.hostUnreadable === true && restartedSince(session.record, bootTime) && !foreignHost(session.record);
    if (session.alive === false || lostAcrossRestart) {
      candidates.push(candidateOf(session, bootTime));
      continue;
    }
    if (foreignHost(session.record) || !hostUnknown(session.record)) continue;
    if (restartedSince(session.record, bootTime)) ageOnly.push(ageSessionOf(session, bootTime));
    if (session.alive !== true && !unknown.some((u) => u.sessionId === session.sessionId)) unknown.push(unknownOf(session));
  }
  return {
    candidates,
    unknown: unknown.filter((u) => !candidates.some((c) => c.sessionId === u.sessionId)),
    ageOnly: ageOnly.filter((a) => !candidates.some((c) => c.sessionId === a.sessionId)),
    unreadable: reader.unreadable,
  };
}

export function scanRecoverableSessions(options: ScanOptions = {}): RecoverCandidate[] {
  return scanSessions(options).candidates;
}

/**
 * The candidate of one session, read from its record alone: its turn and its host process are not checked. Null when there is no
 * record, when its host is of another machine (unless `sameMachine`), or when the machine did not restart since the record was written.
 */
export function candidateForSession({
  omcRoot,
  projectRoot,
  sessionId,
  bootTime,
  sameMachine = false,
}: {
  omcRoot: string;
  projectRoot: string;
  sessionId: string;
  bootTime: number;
  sameMachine?: boolean;
}): RecoverCandidate | null {
  const record = readRecoverRecord(omcRoot, sessionId);
  if (!record) return null;
  if (!sameMachine && foreignHost(record)) return null;
  if (!restartedSince(record, bootTime)) return null;
  return candidateOf({ sessionId, record, projectRoot, omcRoot }, bootTime);
}
