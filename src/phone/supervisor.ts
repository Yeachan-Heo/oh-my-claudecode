/**
 * The loop around `agent.py start`, run as the detached process startVoice starts. The voice process is restarted
 * after RESTART_DELAY_MS, also after exit code 0 (the worker exits 0 when it gives up on LiveKit). A stop passes SIGTERM
 * to the voice process, which finishes the call in progress; after stopWaitMs it is killed. During a call the session
 * is asked every STATUS_POLL_MS, and a blocked session marks the bridge, so the next turn says why it cannot answer.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { readPhoneConfig } from './config.js';
import { phonePaths } from './paths.js';
import { STOP_WAIT_MS, callActive, callDriverContext, installedVersionDir, venvPythonOf, voiceEnvironment } from './process.js';
import { readSecrets } from './secrets.js';
import type { SessionDriver } from './session-driver.js';

export const RESTART_DELAY_MS = 5_000;
export const STATUS_POLL_MS = 10_000;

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
    const child = options.spawnVoice();
    await watchVoice(child, options, stop);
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
    const status = await options.statusOf().catch((): SessionStatus => 'absent');
    if (status === 'blocked') options.markBlocked();
  }
}

/**
 * The one place the session driver is connected to the voice supervisor. Until the driver is connected this throws, so
 * the supervisor never runs without the session check. Replace the body with the real driver; nothing else changes.
 */
export function connectDriver(): SessionDriver {
  throw new Error('no session driver is connected to the voice supervisor');
}

function markBlocked(bridgeDir: string): void {
  mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(join(bridgeDir, 'blocked'), 'blocked\n');
}

/**
 * Entry of the detached supervisor: reads the settings and keys from their files, then supervises the voice process
 * until SIGTERM. The keys go into the environment of the voice process only.
 */
export async function runVoiceSupervisor(options: { driver: SessionDriver }): Promise<void> {
  const { driver } = options;
  const paths = phonePaths();
  const config = readPhoneConfig();
  const dir = installedVersionDir();
  const env = voiceEnvironment(config, readSecrets(), paths, process.env);
  const context = callDriverContext(config);
  const stop = new AbortController();
  process.once('SIGTERM', () => stop.abort());
  await superviseVoice(
    {
      spawnVoice: () => spawn(venvPythonOf(dir), ['agent.py', 'start'], {
        cwd: dir,
        env,
        stdio: ['ignore', 'inherit', 'inherit'],
      }),
      callActive,
      statusOf: async () => driver.status(context),
      markBlocked: () => markBlocked(paths.bridgeDir),
      restartDelayMs: RESTART_DELAY_MS,
      statusPollMs: STATUS_POLL_MS,
      stopWaitMs: STOP_WAIT_MS,
    },
    stop.signal,
  );
}
