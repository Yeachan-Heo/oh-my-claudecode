/**
 * The panel program of one remote worker, `omc team remote-attach --spec <file>`. It checks that the host is the host of the spec,
 * prepares the worker's copy there, and starts the sync of the bridge. The agent starts only once the host has stored the start files,
 * and then the agent's screen is shown. The sync goes on after the screen ends, until the host has drained the run. Before the first
 * screen, the panel takes no keys: Ctrl+C is the ordinary interrupt, and the panel does not stop the sync itself. Once a screen has
 * ended, keys are dropped while no screen is shown, and Ctrl+C stops the sync. When the screen ends while the sync goes on, it is
 * shown again once the link has come back since the screen was shown.
 * Until the agent has started, a host that does not answer is asked again within the time limit of the start. When the limit runs out,
 * the link is recorded as ended with the reason.
 */
import { spawn, spawnSync } from 'child_process';
import { RemoteError } from '../../scripts/lib/remote-runs.mjs';
import { loadSshHosts, sshTargetArgs, type SshHost } from '../lib/ssh-hosts.js';
import { exchange } from '../lib/remote-exchange.js';
import { syncRemoteWorker } from './remote-bridge.js';
import { readRemoteSpec, verdictReasons } from './remote-launch.js';
import { readRemoteLink, writeRemoteLink } from './remote-link.js';
import type { RemoteLaunchSpec } from './remote-protocol.js';
import { SSH_LIFE_ARGS } from './remote-transfer.js';
import { teamReadConfig } from './team-ops.js';
import type { WorkerInfo } from './types.js';

/** The exit code of a panel that Ctrl+C ended while no screen was shown. */
const INTERRUPT_CODE = 130;
const CTRL_C = 0x03;
/** The sequences that leave the agent's screen when the panel stops ssh: the alternate screen, the mouse and paste modes, and the hidden cursor. */
const SCREEN_RESET = '\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[0m\r\n';
/** How long ssh has to end after the panel stops it, before the panel kills it: ssh may ignore SIGTERM or be stopped. */
const SCREEN_KILL_MS = 3_000;
/** The margin the panel keeps under the leader's limits of a remote start, so it records the end before the leader gives up. */
const LEADER_MARGIN_MS = 10_000;

/** The time limits of the panel. The host has `linkMs` to connect; from the first connection, it has `startMs` to start the agent. */
export interface RemoteAttachLimits {
  linkMs: number;
  startMs: number;
  /** The pause before a call whose reply was lost is asked again. */
  retryMs: number;
}

/** The limits of the panel: the leader's limits of a remote start (REMOTE_START_LIMITS in runtime-v2.ts), less the margin. */
export const REMOTE_ATTACH_LIMITS: RemoteAttachLimits = {
  linkMs: 60_000 - LEADER_MARGIN_MS,
  startMs: 180_000 - LEADER_MARGIN_MS,
  retryMs: 2_000,
};

/** The reply of the host: one event line. */
interface HostReply {
  event: string;
  [field: string]: unknown;
}

/** How the sync ended: its exit code, or the error that ended it. */
type SyncEnd = { code: number } | { error: unknown };

/** The time the panel has to start the agent. The limit counts as the leader's wait does: the link connects within `linkMs`, then the host has `startMs` from the first connection. */
interface StartLimit {
  /** Resolves once the time has run out, so a wait for the sync is cut at the limit. */
  expired: Promise<'expired'>;
  /** The time left, in milliseconds. */
  left(): number;
  /** Called at each connection. Only the first one moves the limit. */
  connect(): void;
  /** Ends the timer of `expired`. The time left still counts. */
  stop(): void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hostNamed(name: string, cwd: string): SshHost {
  const host = loadSshHosts(cwd).find((entry) => entry.name === name);
  if (host === undefined) throw new RemoteError('host_unknown', `no ssh host named ${name} is in the registry`);
  return host;
}

function startLimitOf(limits: RemoteAttachLimits): StartLimit {
  let deadline = 0;
  let connected = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expire = (): void => undefined;
  const expired = new Promise<'expired'>((resolve) => {
    expire = () => {
      resolve('expired');
    };
  });
  const arm = (ms: number): void => {
    deadline = Date.now() + ms;
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(expire, ms);
  };
  arm(limits.linkMs);
  return {
    expired,
    left: () => Math.max(0, deadline - Date.now()),
    connect: () => {
      if (connected) return;
      connected = true;
      arm(limits.startMs);
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** The launch attempt of the panel: the one the panel runs under, or the one the team records for the worker. */
function attemptOf(info: { launch_attempt_id?: string }): string {
  const fromPanel = process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID ?? '';
  const attempt = fromPanel !== '' ? fromPanel : (info.launch_attempt_id ?? '');
  if (attempt === '') throw new RemoteError('attempt_missing', 'the worker has no launch attempt to start');
  return attempt;
}

/** Whether the host's state of the worker holds a run that started under this attempt. The run may have ended since. */
function ranAttempt(state: HostReply, attempt: string): boolean {
  return typeof state.run === 'number' && state.run > 0 && state.launch_attempt_id === attempt;
}

/** One short call to the host, which answers with one event. An `error` event, or no event at all, is a RemoteError. */
async function ask(host: SshHost, request: Record<string, unknown>, timeoutMs: number): Promise<HostReply> {
  const received: { reply?: HostReply } = {};
  const result = await exchange(host, request, timeoutMs, (event) => {
    received.reply = event;
    return true;
  });
  const { reply } = received;
  if (reply === undefined) {
    const detail = result.stderr.trim();
    throw new RemoteError('host_unreachable', detail === '' ? 'the host did not answer' : `the host did not answer: ${detail}`);
  }
  if (reply.event === 'error') {
    throw new RemoteError(
      typeof reply.code === 'string' ? reply.code : 'host_refused',
      typeof reply.message === 'string' ? reply.message : 'the host refused the request',
    );
  }
  return reply;
}

/**
 * Calls the host until it answers. A call whose reply was lost is asked again after `retryMs`, with the time left as its wait, until the
 * limit runs out or `giveUp` holds. Any other refusal ends the call at once. The last lost reply is the error that is thrown.
 */
async function untilAnswered<T>(
  limit: StartLimit,
  retryMs: number,
  giveUp: () => boolean,
  call: (timeoutMs: number) => Promise<T>,
): Promise<T> {
  for (;;) {
    try {
      return await call(limit.left());
    } catch (error) {
      if (!(error instanceof RemoteError) || error.code !== 'host_unreachable') throw error;
      if (limit.left() === 0) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(retryMs, limit.left())));
      if (giveUp() || limit.left() === 0) throw error;
    }
  }
}

/** Checks the host: it must be the host the spec names, or nothing is started on it. */
async function probe(host: SshHost, spec: RemoteLaunchSpec, workspace: string, timeoutMs: number): Promise<void> {
  const reply = await ask(
    host,
    {
      op: 'worker_probe',
      workspace,
      commits: [spec.base_commit],
      check: { agent: spec.agent, model: spec.model, effort: spec.effort, role: spec.role },
    },
    timeoutMs,
  );
  if (reply.event !== 'worker_probe') throw new RemoteError('probe_failed', 'the host did not answer the probe');
  if (reply.host_id !== spec.host_id) throw new RemoteError('peer_changed', 'the host of this worker has changed');
}

async function prepare(host: SshHost, spec: RemoteLaunchSpec, timeoutMs: number): Promise<void> {
  const reply = await ask(
    host,
    {
      op: 'worker_prepare',
      worker_id: spec.worker_id,
      spec: {
        repo: spec.repo,
        team: spec.team,
        worker: spec.worker,
        agent: spec.agent,
        model: spec.model,
        effort: spec.effort,
        role: spec.role,
        base_commit: spec.base_commit,
        initial_prompt: spec.initial_prompt,
      },
    },
    timeoutMs,
  );
  if (reply.event !== 'prepared') throw new RemoteError('prepare_failed', 'the host did not prepare the worker');
}

/** Starts the agent with the launch attempt of the panel. The reply is the state of the worker after the start. */
async function start(host: SshHost, spec: RemoteLaunchSpec, attempt: string, timeoutMs: number): Promise<HostReply> {
  const reply = await ask(
    host,
    {
      op: 'worker_start',
      worker_id: spec.worker_id,
      launch_attempt_id: attempt,
      resume_session_id: spec.resume_session_id,
      expect_attempt_id: spec.expect_attempt_id,
    },
    timeoutMs,
  );
  if (reply.event !== 'state') throw new RemoteError('start_failed', 'the host did not answer the start');
  return reply;
}

/**
 * Checks that the worker of the team is this remote worker, and that its host is the one the spec names. Then it checks the host and
 * prepares the worker's copy there. Nothing is started before both pass.
 */
async function readyHost(
  spec: RemoteLaunchSpec,
  cwd: string,
  info: WorkerInfo,
  limit: StartLimit,
  limits: RemoteAttachLimits,
): Promise<SshHost> {
  const remote = info.remote;
  if (remote === undefined || remote.host !== spec.host || remote.worker_id !== spec.worker_id) {
    throw new RemoteError('worker_mismatch', 'the worker of the team is not this remote worker');
  }
  const host = hostNamed(spec.host, cwd);
  await untilAnswered(limit, limits.retryMs, () => false, (timeoutMs) => probe(host, spec, remote.workspace, timeoutMs));
  await untilAnswered(limit, limits.retryMs, () => false, (timeoutMs) => prepare(host, spec, timeoutMs));
  return host;
}

/**
 * Records the link of the worker as ended, keeping the head fetched so far, the held verdicts, and the reason of the end. The held reason and
 * the exit of the run belong to a launch attempt, so they are kept only when the previous record is of the same attempt. The refused and
 * dropped verdicts follow the attempt the same way, except that a reattach (an expected attempt in the spec) keeps the ones of the link it
 * finds. A panel started by hand (no launch attempt in its environment) that fails while the link of its own attempt is live keeps that
 * record: the agent still runs and its sync still writes the link. A panel OMC started always records the reason, so the leader does not wait
 * for it.
 * The start the host reported for the attempt is kept with them, as the record of its run; an ended link does not prove the agent is live.
 */
async function markEnded(spec: RemoteLaunchSpec, cwd: string, attempt: string, reason: string): Promise<void> {
  const previous = await readRemoteLink(spec.team, spec.worker, cwd);
  const startedByHand = (process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID ?? '') === '';
  if (
    startedByHand &&
    previous?.launch_attempt_id === attempt &&
    previous.started === true &&
    previous.state !== 'ended'
  ) {
    return;
  }
  const sameAttempt = previous?.launch_attempt_id === attempt;
  const carriesRefusals = sameAttempt || spec.expect_attempt_id !== undefined;
  await writeRemoteLink(spec.team, spec.worker, cwd, {
    host: spec.host,
    state: 'ended',
    since: new Date().toISOString(),
    launch_attempt_id: attempt,
    fetched_head: previous?.fetched_head ?? null,
    last_error: reason,
    ...(sameAttempt && previous?.held !== undefined ? { held: previous.held } : {}),
    ...(sameAttempt && previous?.started === true ? { started: true as const } : {}),
    ...(previous?.held_verdicts !== undefined ? { held_verdicts: previous.held_verdicts } : {}),
    ...(carriesRefusals && previous?.rejected_verdicts !== undefined ? { rejected_verdicts: previous.rejected_verdicts } : {}),
    ...(carriesRefusals && previous?.dropped_verdicts !== undefined ? { dropped_verdicts: previous.dropped_verdicts } : {}),
    ...(sameAttempt && previous?.run_exit !== undefined ? { run_exit: previous.run_exit } : {}),
    ...(sameAttempt && previous?.removal_requested === true ? { removal_requested: true as const } : {}),
  });
}

/**
 * Returns a function that tells whether a text is new: true the first time each text is given, and false for every repeat. A retry that repeats
 * a held reason is then not shown again, while two held reasons that differ are both shown once.
 */
export function firstOccurrence(): (text: string) => boolean {
  const seen = new Set<string>();
  return (text) => {
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  };
}

/**
 * Shows the agent's terminal through ssh. The session keeps the agent when the terminal leaves. Resolves when ssh has ended. Once the signal
 * aborts it, ssh is stopped with SIGTERM and killed if it has not ended within SCREEN_KILL_MS, then it is waited for. A killed ssh leaves
 * the terminal mode and the remote screen as they were, so the mode is reset with stty and the screen with SCREEN_RESET; the session on
 * the host goes on.
 */
function attachScreen(host: SshHost, workerId: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn('ssh', ['-tt', ...SSH_LIFE_ARGS, ...sshTargetArgs(host), `worker-attach ${workerId}`], {
      stdio: 'inherit',
      windowsHide: true,
      signal,
    });
    let killed = false;
    let kill: ReturnType<typeof setTimeout> | undefined;
    const force = (): void => {
      kill = setTimeout(() => {
        killed = true;
        child.kill('SIGKILL');
      }, SCREEN_KILL_MS);
    };
    if (signal.aborted) force();
    else signal.addEventListener('abort', force, { once: true });
    const finish = (): void => {
      clearTimeout(kill);
      signal.removeEventListener('abort', force);
    };
    child.on('error', (error) => {
      // An abort emits this error as soon as the kill is sent, before ssh has exited: the close is awaited instead.
      if (signal.aborted && child.pid !== undefined) return;
      finish();
      if (!signal.aborted) console.error(error.message);
      resolve();
    });
    child.on('close', () => {
      finish();
      // A killed ssh does not restore the terminal mode it set. Without stty, such as on Windows, there is nothing to restore.
      if (killed && process.stdin.isTTY) spawnSync('stty', ['sane'], { stdio: ['inherit', 'ignore', 'ignore'] });
      if (signal.aborted && process.stdout.isTTY) process.stdout.write(SCREEN_RESET);
      resolve();
    });
  });
}

/**
 * Takes the keys of the terminal while no screen is shown: they are dropped, and Ctrl+C resolves `onInterrupt`. Returns the function
 * that gives the terminal back in its ordinary mode. Without a terminal there is nothing to take.
 */
function holdTerminal(onInterrupt: () => void): () => void {
  const input = process.stdin;
  if (!input.isTTY) return () => undefined;
  const onData = (chunk: Buffer): void => {
    if (chunk.includes(CTRL_C)) onInterrupt();
  };
  input.setRawMode(true);
  input.on('data', onData);
  input.resume();
  return () => {
    input.off('data', onData);
    input.setRawMode(false);
    input.pause();
  };
}

/**
 * Holds the terminal while no screen is shown, until the link is back or the sync ends. Ctrl+C stops the sync and ends with the
 * interrupt code; the other keys are dropped.
 */
async function waitWhileDisconnected(
  end: Promise<SyncEnd>,
  linked: Promise<'linked'>,
  stop: () => void,
): Promise<SyncEnd | 'linked'> {
  let release = (): void => undefined;
  const interrupted = new Promise<SyncEnd>((resolve) => {
    release = holdTerminal(() => {
      stop();
      resolve({ code: INTERRUPT_CODE });
    });
  });
  try {
    return await Promise.race([end, linked, interrupted]);
  } finally {
    release();
  }
}

function exitCodeOf(end: SyncEnd): number {
  if ('error' in end) {
    console.error(messageOf(end.error));
    return 1;
  }
  return end.code;
}

async function attach(specPath: string, cwd: string, limits: RemoteAttachLimits): Promise<number> {
  const spec = readRemoteSpec(specPath);
  const config = await teamReadConfig(spec.team, cwd);
  if (config === null) throw new RemoteError('team_missing', 'the team of this worker has no state in the leader');
  const info = config.workers.find((entry) => entry.name === spec.worker);
  if (info === undefined) throw new RemoteError('worker_mismatch', 'the worker of the team is not this remote worker');
  const attempt = attemptOf(info);

  const limit = startLimitOf(limits);
  let host: SshHost;
  try {
    host = await readyHost(spec, cwd, info, limit, limits);
  } catch (error) {
    limit.stop();
    await markEnded(spec, cwd, attempt, messageOf(error));
    throw error;
  }

  const sync: { ended: boolean; linked: boolean; connections: number; lostReason?: string } = { ended: false, linked: false, connections: 0 };
  // The agent of another attempt that the start found alive: the sync follows its run, and its end ends the panel.
  let adopted: { run: number; attempt: string } | undefined;
  const controller = new AbortController();
  let markFirstSync = (): void => undefined;
  const firstSync = new Promise<'synced'>((resolve) => {
    markFirstSync = () => {
      resolve('synced');
    };
  });
  let wakeLinked = (): void => undefined;
  const showHold = firstOccurrence();
  // A sync that fails leaves nothing to follow, so the screen is closed with it. The session on the host keeps the agent.
  const screenStop = new AbortController();
  // The screen shown now. A failed sync waits for it to end, so the terminal is reset before the panel shows anything.
  let screen: Promise<void> = Promise.resolve();
  const end = syncRemoteWorker(specPath, {
    cwd,
    launchAttemptId: attempt,
    adoptedRun: () => adopted,
    signal: controller.signal,
    onFirstSync: () => {
      markFirstSync();
    },
    onConnected: () => {
      sync.connections += 1;
      sync.linked = true;
      limit.connect();
      wakeLinked();
    },
    onRetry: (retry) => {
      sync.linked = false;
      // The reason of the last lost connection, which a sync that never connects ends with.
      sync.lostReason = retry.message;
      // The first loss of a connection is shown at once, even while the screen is up.
      if (retry.attempt === 1) process.stdout.write(`[omc] connection to ${spec.host} lost, retrying\n`);
    },
    onHeld: (reason) => {
      // Every retry of a held verdict repeats its reason, so each reason is shown once, however many verdicts are held.
      if (!showHold(reason)) return;
      process.stdout.write(`[omc] the verdict of ${spec.worker} is held: ${reason}\n`);
    },
  }).then(
    (code): SyncEnd => {
      sync.ended = true;
      return { code };
    },
    (error: unknown): SyncEnd => {
      sync.ended = true;
      return { error };
    },
  ).then(async (outcome) => {
    if ('error' in outcome) {
      screenStop.abort();
      await screen;
    }
    // However the sync ended, its link holds the reasons its verdicts were refused or dropped; the panel shows them once here.
    for (const reason of verdictReasons(await readRemoteLink(spec.team, spec.worker, cwd))) {
      process.stdout.write(`[omc] the verdict of ${spec.worker} was not stored: ${reason}\n`);
    }
    return outcome;
  });

  let state: HostReply;
  // The start that failed on a run of another attempt: the panel fails with it once that run has drained.
  let notStarted: RemoteError | undefined;
  try {
    // The agent starts only after the first sync has stored the start files, so an early end of the sync is the result.
    const early = await Promise.race([firstSync, end, limit.expired]);
    limit.stop();
    if (early === 'expired') {
      const detail = sync.linked || sync.lostReason === undefined ? '' : `: ${sync.lostReason}`;
      throw new RemoteError('start_timeout', `the host did not get the worker ready in time${detail}`);
    }
    if (early !== 'synced') return exitCodeOf(early);

    state = await untilAnswered(limit, limits.retryMs, () => sync.ended, (timeoutMs) =>
      start(host, spec, attempt, timeoutMs),
    );
    if (state.alive !== true && !ranAttempt(state, attempt)) {
      const message = `no agent of attempt ${attempt} is running for ${spec.worker}`;
      // A run that ended without this panel and has not drained still holds work for the leader: the sync follows it to its drain, and
      // the start fails only after that.
      if (typeof state.run !== 'number' || state.run <= 0 || typeof state.launch_attempt_id !== 'string' || state.drained === true) {
        throw new RemoteError('start_failed', message);
      }
      notStarted = new RemoteError('start_failed', message);
      adopted = { run: state.run, attempt: state.launch_attempt_id };
    }
    if (state.alive === true && typeof state.run === 'number' && typeof state.launch_attempt_id === 'string' && state.launch_attempt_id !== attempt) {
      adopted = { run: state.run, attempt: state.launch_attempt_id };
    }
  } catch (error) {
    limit.stop();
    // A sync that ended on its own already wrote its record, and that record is kept: its error or its exit code is the result.
    const finished = sync.ended;
    // Nothing is left to follow: the sync is stopped and its end awaited, so the link does not stay connected.
    controller.abort();
    const outcome = await end;
    if (finished) {
      if ('error' in outcome) throw outcome.error;
      return outcome.code;
    }
    await markEnded(spec, cwd, attempt, messageOf(error));
    throw error;
  }
  // The run has ended: the sync ends once the host has drained it, with the agent's exit code.
  if (state.alive !== true) {
    const outcome = await end;
    if (notStarted === undefined) return exitCodeOf(outcome);
    if ('error' in outcome) throw outcome.error;
    await markEnded(spec, cwd, attempt, notStarted.message);
    throw notStarted;
  }

  for (;;) {
    if (sync.ended) return exitCodeOf(await end);
    const shown = sync.connections;
    screen = attachScreen(host, spec.worker_id, screenStop.signal);
    await screen;
    if (sync.ended) return exitCodeOf(await end);
    // The link came back while the screen was up, so the screen is shown again at once.
    if (sync.linked && sync.connections !== shown) continue;
    // The screen ended while the sync goes on. It is shown again once the link is back.
    const linked = new Promise<'linked'>((resolve) => {
      wakeLinked = () => {
        resolve('linked');
      };
    });
    process.stdout.write(`[omc] syncing with ${spec.host}; Ctrl+C stops it\n`);
    const outcome = await waitWhileDisconnected(end, linked, () => controller.abort());
    if (outcome !== 'linked') return exitCodeOf(outcome);
  }
}

/**
 * Runs the panel of one remote worker and resolves with its exit code. Every error is reported on the terminal and gives 1.
 * The sync may still run when this resolves, until the host has drained the worker; the caller sets the exit code and lets the
 * process end when the sync has ended. `limits` are the time limits of the start; tests pass short ones.
 */
export async function runRemoteAttach(
  specPath: string,
  cwd: string,
  limits: RemoteAttachLimits = REMOTE_ATTACH_LIMITS,
): Promise<number> {
  try {
    return await attach(specPath, cwd, limits);
  } catch (error) {
    console.error(messageOf(error));
    return 1;
  }
}
