/**
 * Watch state and the watch gate for verify-pr. The gate is a Monitor-driven loop: every 120 s it reads the PR
 * head and prints only `resync <sha>` (a new head to verify) or `stop <merged|closed>`. Silence starts no turn.
 *
 * State lives in `<stateDir>/<pr>.json`, written under its file lock. One process owns the gate at a time
 * through `<stateDir>/<pr>.owner.json`; a second gate exits with code 3.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync, withFileLockSync, type FileLockHandle } from '../../lib/file-lock.js';
import { runGh } from './gh.js';

export const WATCH_INTERVAL_MS = 120_000;
export const OWNER_EXIT_CODE = 3;
/** Consecutive failed polls (gh errors) the gate tolerates before it exits with WATCH_FAILED_EXIT_CODE. */
export const WATCH_MAX_FAILURES = 5;
export const WATCH_FAILED_EXIT_CODE = 4;
/** Time a state update waits for a lock held by another process before it fails. */
const STATE_LOCK_TIMEOUT_MS = 2000;

export interface WatchState {
  pr: number;
  registrationNonce: string;
  /** Rounds registered with --watch; the next round is seq + 1 for a round that is not registered. */
  seq: number;
  verifiedHeads: string[];
  inFlightHeads: string[];
  deferredHeads: string[];
}

export interface PrFacts {
  state: string;
  headRefOid: string;
}

const SHA = /^[0-9a-f]{40}$/;
const NONCE = /^[0-9a-f]{64}$/;

/** A state body that cannot be used. Polling again reads the same body, so the gate does not retry it. */
export class WatchStateError extends Error {}

/** Shape guard: a state body must carry every field with its type. A body of identity keys only is refused. */
export function assertWatchState(value: unknown, pr: number): WatchState {
  const state = value as Partial<WatchState> | null;
  const shapeOk = typeof state === 'object' && state !== null
    && state.pr === pr
    && typeof state.registrationNonce === 'string' && NONCE.test(state.registrationNonce)
    && Number.isInteger(state.seq) && (state.seq as number) >= 0
    && isShaList(state.verifiedHeads) && isShaList(state.inFlightHeads) && isShaList(state.deferredHeads);
  if (!shapeOk) throw new WatchStateError(`watch state for PR ${pr} has an invalid shape`);
  return state as WatchState;
}

function isShaList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && SHA.test(item));
}

function statePath(stateDir: string, pr: number): string {
  return join(stateDir, `${pr}.json`);
}

export function loadWatchState(stateDir: string, pr: number): WatchState | undefined {
  const path = statePath(stateDir, pr);
  if (!existsSync(path)) return undefined;
  return assertWatchState(JSON.parse(readFileSync(path, 'utf8')), pr);
}

/** Read-modify-write of one state file under its lock, written atomically. */
function updateWatchState(stateDir: string, pr: number, change: (state: WatchState) => WatchState): WatchState {
  mkdirSync(stateDir, { recursive: true });
  const path = statePath(stateDir, pr);
  return withFileLockSync(lockPathFor(path), () => {
    const current = loadWatchState(stateDir, pr) ?? {
      pr,
      registrationNonce: randomBytes(32).toString('hex'),
      seq: 0,
      verifiedHeads: [],
      inFlightHeads: [],
      deferredHeads: [],
    };
    const next = assertWatchState(change(current), pr);
    atomicWriteJsonSync(path, next);
    return next;
  }, { timeoutMs: STATE_LOCK_TIMEOUT_MS });
}

/** The state for a PR, created on first use. */
export function ensureWatchState(stateDir: string, pr: number): WatchState {
  return updateWatchState(stateDir, pr, (state) => state);
}

/**
 * Registers a round before its prepare: the sequence number grows by one. With the round's head, that head alone is in
 * flight, so the gate neither resyncs it again nor starts another round for it while the round runs. A head that was in
 * flight before is no longer waited for: the registered round replaces it, and completing that old head then fails.
 */
export function registerRound(stateDir: string, pr: number, head?: string): WatchState {
  return updateWatchState(stateDir, pr, (state) => {
    const next = { ...state, seq: state.seq + 1 };
    if (head === undefined) return next;
    return {
      ...next,
      inFlightHeads: [head],
      deferredHeads: state.deferredHeads.filter((item) => item !== head),
    };
  });
}

/** One poll: decides from the PR facts whether a head needs a round. Returns the line to print, or undefined for silence. */
export function pollWatchGate(stateDir: string, pr: number, facts: PrFacts): string | undefined {
  if (facts.state === 'MERGED' || facts.state === 'CLOSED') return `stop ${facts.state.toLowerCase()}`;
  const head = facts.headRefOid;
  const outcome: { line?: string } = {};
  updateWatchState(stateDir, pr, (state) => {
    if (state.verifiedHeads.includes(head) || state.inFlightHeads.includes(head)) return state;
    if (state.inFlightHeads.length > 0) {
      // A round is running: the new head waits until complete() frees the gate.
      return state.deferredHeads.includes(head) ? state : { ...state, deferredHeads: [...state.deferredHeads, head] };
    }
    outcome.line = `resync ${head}`;
    return {
      ...state,
      inFlightHeads: [head],
      deferredHeads: state.deferredHeads.filter((item) => item !== head),
    };
  });
  return outcome.line;
}

/** Marks an in-flight head verified; the deferred head is printed by the next poll. */
export function completeHead(stateDir: string, pr: number, head: string): WatchState {
  return updateWatchState(stateDir, pr, (state) => {
    if (!state.inFlightHeads.includes(head)) throw new Error(`head ${head} is not in flight for PR ${pr}`);
    return {
      ...state,
      inFlightHeads: state.inFlightHeads.filter((item) => item !== head),
      verifiedHeads: state.verifiedHeads.includes(head) ? state.verifiedHeads : [...state.verifiedHeads, head],
    };
  });
}

/** Gives back the in-flight heads so the next poll resyncs them; with resetCursor the verified heads are forgotten too. */
export function releaseWatch(stateDir: string, pr: number, options: { resetCursor?: boolean } = {}): WatchState {
  return updateWatchState(stateDir, pr, (state) => ({
    ...state,
    inFlightHeads: [],
    verifiedHeads: options.resetCursor ? [] : state.verifiedHeads,
  }));
}

/** Clears the in-flight and deferred heads so the next poll starts the current head afresh. */
export function restartWatch(stateDir: string, pr: number): WatchState {
  return updateWatchState(stateDir, pr, (state) => ({ ...state, inFlightHeads: [], deferredHeads: [] }));
}

export function fetchPrFacts(pr: number, repo: string): PrFacts {
  const text = runGh(['pr', 'view', String(pr), '--repo', repo, '--json', 'state,headRefOid']);
  return JSON.parse(text) as PrFacts;
}

/**
 * The gate loop. Holds the owner lock for its lifetime; a second gate for the same PR gets null from
 * acquireFileLockSync and the caller exits with OWNER_EXIT_CODE. `once` polls a single time (for tests and the skill).
 * A failed poll is reported on stderr and the loop goes on. WATCH_MAX_FAILURES in a row, a failed `once` poll, or a
 * state body of the wrong shape exit with WATCH_FAILED_EXIT_CODE; each of those first prints `stop failed <reason>` on
 * stdout, so a Monitor-driven gate that has died wakes the session.
 */
export async function runWatchGate(options: {
  stateDir: string;
  pr: number;
  repo: string;
  once?: boolean;
  intervalMs?: number;
  readFacts?: (pr: number, repo: string) => PrFacts;
  print: (line: string) => void;
}): Promise<number> {
  mkdirSync(options.stateDir, { recursive: true });
  const owner: FileLockHandle | null = acquireFileLockSync(join(options.stateDir, `${options.pr}.owner.json`));
  if (!owner) return OWNER_EXIT_CODE;
  const readFacts = options.readFacts ?? fetchPrFacts;
  let failures = 0;
  try {
    for (;;) {
      let line: string | undefined;
      try {
        line = pollWatchGate(options.stateDir, options.pr, readFacts(options.pr, options.repo));
        failures = 0;
      } catch (error) {
        failures += 1;
        const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ');
        process.stderr.write(`watch poll failed (${failures} of ${WATCH_MAX_FAILURES}): ${message}\n`);
        if (options.once || failures >= WATCH_MAX_FAILURES || error instanceof WatchStateError) {
          options.print(`stop failed: ${message}`);
          return WATCH_FAILED_EXIT_CODE;
        }
      }
      if (line) options.print(line);
      if (options.once || line?.startsWith('stop ')) return 0;
      await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? WATCH_INTERVAL_MS));
    }
  } finally {
    releaseFileLockSync(owner);
  }
}
