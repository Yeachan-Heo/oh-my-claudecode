/**
 * The loop around `agent.py start`, run as the detached process startVoice starts (`phone supervise` of this CLI). The
 * voice process is restarted after RESTART_DELAY_MS, also after exit code 0 (the worker exits 0 when it gives up on
 * LiveKit). A stop passes SIGTERM to the voice process, which finishes the call in progress; after stopWaitMs it is
 * killed. During a call the session is asked every STATUS_POLL_MS: a blocked session marks the bridge, so the next turn
 * says why it cannot answer; any other state the session reports removes that mark. A failed check leaves it as it is.
 * The voice-ready mark is removed before each start and after each exit, so a start waits for the process it started.
 *
 * Beside the loop, PermissionDesk answers the phone session's permission requests. During a call it puts an
 * irreversible action to the owner through the bridge; every other case is refused (see PermissionDesk).
 */
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { readPhoneConfig } from './config.js';
import { keysForLivekit } from './livekit.js';
import { detachedReceiver, missedCallAuthToken, runMissedCallKeeper } from './missed-call.js';
import { phonePaths } from './paths.js';
import {
  STOP_WAIT_MS,
  callActive,
  callDriverContext,
  clearVoiceLeftovers,
  spawnVoiceProcess,
  voiceEnvironment,
  voiceReadyPath,
  voiceVersionDir,
} from './process.js';
import {
  bridgeExchange,
  coordinatorPermissions,
  phoneSessionKey,
  questionOf,
  type PermissionAnswer,
  type PermissionExchange,
  type PermissionPort,
  type PermissionQuestion,
  type PermissionRequest,
} from './permissions.js';
import { readSecrets, secretsForModel } from './secrets.js';
import type { SessionDriver } from './session-driver.js';

export const RESTART_DELAY_MS = 5_000;
export const STATUS_POLL_MS = 10_000;
/**
 * How long the owner has to answer, counted from the moment the question is written. The voice process gives the owner
 * 30 s from the end of the question (consent.py), and that is the hard end. The question is spoken after it is written,
 * so this wait is longer than 30 s, and the voice process's limit is the one that applies. A call that ends refuses at once.
 */
export const PERMISSION_WAIT_MS = 120_000;
/** How often the permission desk looks at the coordinator's requests and at the answer file. */
export const PERMISSION_POLL_MS = 1_000;

export type SessionStatus = 'waiting' | 'working' | 'blocked' | 'absent';

export interface SupervisorOptions {
  /** Starts the voice process: `agent.py start`. */
  spawnVoice(): ChildProcess;
  /** Whether a call is in progress. The session is asked only then. */
  callActive(): boolean;
  /** Asks the session of the phone for its state. */
  statusOf(): Promise<SessionStatus>;
  /** Marks the bridge blocked, so the next turn says the reason instead of waiting. */
  markBlocked(): void;
  /** Removes the blocked mark once the session is no longer blocked. */
  clearBlocked(): void;
  /** Removes the voice-ready mark: the next start waits for the process it starts, not for an earlier one. */
  clearReady(): void;
  restartDelayMs: number;
  statusPollMs: number;
  /** How long a stop lets the voice process finish its call before it is killed. */
  stopWaitMs: number;
}

/**
 * Keeps the voice process running until `stop` aborts. Then it passes the stop on, waits for the process to end and
 * returns. A stop that comes before a start means no start at all.
 */
export async function superviseVoice(options: SupervisorOptions, stop: AbortSignal): Promise<void> {
  while (!stop.aborted) {
    options.clearReady();
    const child = options.spawnVoice();
    await watchVoice(child, options, stop);
    options.clearReady();
    if (stop.aborted) return;
    await sleep(options.restartDelayMs, undefined, { signal: stop }).catch(() => {});
  }
}

/** Waits until the voice process ends. A stop sends SIGTERM and, after stopWaitMs, SIGKILL. */
async function watchVoice(child: ChildProcess, options: SupervisorOptions, stop: AbortSignal): Promise<void> {
  const ended = new AbortController();
  let killTimer: NodeJS.Timeout | undefined;
  const onStop = (): void => {
    if (ended.signal.aborted) return;
    child.kill('SIGTERM');
    killTimer = setTimeout(() => child.kill('SIGKILL'), options.stopWaitMs);
  };
  stop.addEventListener('abort', onStop, { once: true });
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    // An error without a pid means the process never started; with a pid the exit event follows.
    child.once('error', () => {
      if (child.pid === undefined) resolve();
    });
  });
  const polling = pollStatus(options, ended.signal);
  await exited;
  ended.abort();
  clearTimeout(killTimer);
  stop.removeEventListener('abort', onStop);
  await polling;
}

/** Every STATUS_POLL_MS during a call, asks the session and marks the bridge when it is blocked. Ends with the process. */
async function pollStatus(options: SupervisorOptions, ended: AbortSignal): Promise<void> {
  for (;;) {
    try {
      await sleep(options.statusPollMs, undefined, { signal: ended });
    } catch {
      return;
    }
    if (!options.callActive()) continue;
    const status = await options.statusOf().catch((): SessionStatus | null => null);
    // A failed check says nothing about the session, so the mark stays as it is.
    if (status === null) continue;
    if (status === 'blocked') options.markBlocked();
    else options.clearBlocked();
  }
}

const NOT_ASKED_MESSAGE = 'The phone session asks the owner by phone only about irreversible actions, so this action was refused.';
const REFUSED_MESSAGE = 'The owner did not allow this action by phone, so it was not done.';

export interface PermissionDeskOptions {
  /** The coordinator's requests of the phone session. */
  port: PermissionPort;
  /** The question and answer files in the bridge folder. */
  exchange: PermissionExchange;
  /** Whether a call is in progress. A question is asked only during a call. */
  inCall(): boolean;
  /** A monotonic clock in milliseconds. */
  now(): number;
  /** How long the owner has to answer, from the moment the question is written. */
  waitMs: number;
}

interface OpenQuestion {
  question: PermissionQuestion;
  askedAt: number;
}

/**
 * Decides the permission requests of the phone session, one question at a time.
 *
 * - An ordinary tool is refused without a question.
 * - A request that arrives outside a call is refused at once.
 * - During a call an irreversible action is put to the owner. The answer decides that one request: a request repeated
 *   later is a new request and is asked again.
 * - Refused without an answer: no answer within waitMs, the call ends, the question is cut off, the answer cannot be
 *   read, or the answer names another request. close() refuses an open question.
 *
 * tick() never throws: a failed read of the coordinator leaves the requests for the next tick.
 */
export class PermissionDesk {
  private readonly options: PermissionDeskOptions;
  private open: OpenQuestion | null = null;
  private readonly decided = new Set<string>();

  constructor(options: PermissionDeskOptions) {
    this.options = options;
  }

  /** One step: follows the open question, or takes the next request. */
  tick(): void {
    if (this.open !== null) this.follow(this.open);
    else this.takeNext();
  }

  /** The voice process ended: an open question is refused. */
  close(): void {
    if (this.open !== null) this.settle(this.open, false);
  }

  private follow(open: OpenQuestion): void {
    if (!this.options.inCall()) return this.settle(open, false);
    let answer: PermissionAnswer | null;
    try {
      answer = this.options.exchange.answer();
    } catch {
      return this.settle(open, false);
    }
    if (answer !== null) {
      return this.settle(open, answer.id === open.question.id && answer.allowed);
    }
    if (!this.options.exchange.questionOpen()) return this.settle(open, false);
    if (this.options.now() - open.askedAt >= this.options.waitMs) return this.settle(open, false);
  }

  private takeNext(): void {
    let requests: PermissionRequest[];
    try {
      requests = this.options.port.list();
    } catch {
      return;
    }
    for (const request of requests) {
      if (this.decided.has(request.requestId)) continue;
      const question = questionOf(request);
      if (question === null) {
        this.decideAtOnce(request.requestId, NOT_ASKED_MESSAGE);
        continue;
      }
      if (!this.options.inCall()) {
        this.decideAtOnce(request.requestId, REFUSED_MESSAGE);
        continue;
      }
      try {
        this.options.exchange.ask(question);
      } catch {
        this.decideAtOnce(request.requestId, REFUSED_MESSAGE);
        continue;
      }
      this.open = { question, askedAt: this.options.now() };
      return;
    }
  }

  private settle(open: OpenQuestion, allowed: boolean): void {
    this.open = null;
    this.decided.add(open.question.id);
    this.options.exchange.clear();
    this.decideSafely(open.question.id, allowed);
  }

  private decideAtOnce(requestId: string, message: string): void {
    this.decided.add(requestId);
    this.decideSafely(requestId, false, message);
  }

  /** A decision the coordinator refuses (the request already expired or was decided) changes nothing here. */
  private decideSafely(requestId: string, allowed: boolean, message = REFUSED_MESSAGE): void {
    try {
      this.options.port.decide(requestId, allowed, message);
    } catch {
      // The gate has its own answer for this request; the desk has none left to give.
    }
  }
}

/** Runs the desk every PERMISSION_POLL_MS until `done` aborts, then closes it. */
export async function runPermissionDesk(desk: PermissionDesk, done: AbortSignal, pollMs: number = PERMISSION_POLL_MS): Promise<void> {
  while (!done.aborted) {
    await sleep(pollMs, undefined, { signal: done }).catch(() => undefined);
    if (!done.aborted) desk.tick();
  }
  desk.close();
}

function markBlocked(bridgeDir: string): void {
  mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(join(bridgeDir, 'blocked'), 'blocked\n');
}

function clearBlocked(bridgeDir: string): void {
  rmSync(join(bridgeDir, 'blocked'), { force: true });
}

/**
 * Entry of the detached supervisor: reads the settings and keys from their files, then supervises the voice process
 * until SIGTERM, with the permission desk beside it and the missed-call receiver kept running while the missed call is on.
 * The keys go into the environment of the voice process only.
 */
export async function runVoiceSupervisor(options: { driver: SessionDriver }): Promise<void> {
  const { driver } = options;
  const paths = phonePaths();
  const config = readPhoneConfig();
  const dir = voiceVersionDir();
  const env = voiceEnvironment(
    config,
    keysForLivekit(config.livekitUrl, secretsForModel(config.model, readSecrets())),
    paths,
    process.env,
  );
  const context = callDriverContext(config);
  const stop = new AbortController();
  // Every SIGTERM asks for the stop; abort() does nothing once asked, so a repeated signal changes nothing.
  process.on('SIGTERM', () => stop.abort());
  const desk = new PermissionDesk({
    port: coordinatorPermissions(phoneSessionKey()),
    exchange: bridgeExchange(paths.bridgeDir),
    inCall: callActive,
    now: () => performance.now(),
    waitMs: PERMISSION_WAIT_MS,
  });
  // The desk runs while the voice process is supervised, so a call that is finishing keeps its permission questions.
  const supervisionDone = new AbortController();
  // A voice process a dead supervisor left is ended, and the call files are cleared, before this supervisor starts its own.
  await clearVoiceLeftovers(stop.signal);
  await Promise.all([
    superviseVoice(
      {
        spawnVoice: () => spawnVoiceProcess(dir, env),
        callActive,
        statusOf: async () => driver.status(context),
        markBlocked: () => markBlocked(paths.bridgeDir),
        clearBlocked: () => clearBlocked(paths.bridgeDir),
        clearReady: () => rmSync(voiceReadyPath(), { force: true }),
        restartDelayMs: RESTART_DELAY_MS,
        statusPollMs: STATUS_POLL_MS,
        stopWaitMs: STOP_WAIT_MS,
      },
      stop.signal,
    ).finally(() => supervisionDone.abort()),
    runPermissionDesk(desk, supervisionDone.signal),
    runMissedCallKeeper(
      { readConfig: readPhoneConfig, authToken: missedCallAuthToken, receiver: detachedReceiver },
      supervisionDone.signal,
    ),
  ]);
}
