/**
 * The panel program of one remote worker, `omc team remote-attach --spec <file>`. It checks that the host is the host of the spec,
 * prepares the worker's copy there, and starts the sync of the bridge. The agent starts only once the host has stored the start files,
 * and then the agent's screen is shown. The sync goes on after the screen ends, until the host has drained the run. While the link is
 * down, keys are dropped, and Ctrl+C stops the sync. When the screen ends while the sync goes on, it is shown again once the link is
 * back.
 */
import { spawn } from 'child_process';
import { readFileSync } from 'fs';
import { RemoteError } from '../../scripts/lib/remote-runs.mjs';
import { loadSshHosts, sshTargetArgs, type SshHost } from '../lib/ssh-hosts.js';
import { exchange } from '../lib/remote-exchange.js';
import { syncRemoteWorker } from './remote-bridge.js';
import { readRemoteLink, writeRemoteLink } from './remote-link.js';
import { REMOTE_WORKER_ID_PATTERN, type RemoteLaunchSpec } from './remote-protocol.js';
import { SSH_LIFE_ARGS } from './remote-transfer.js';
import { teamReadConfig } from './team-ops.js';

/** The exit code of a panel that Ctrl+C ended while the link was down. */
const INTERRUPT_CODE = 130;
const CTRL_C = 0x03;
/** The longest wait of a short call to the host. The host answers within its own limits. */
const CALL_MS = 60_000;
/** The longest wait for the host to prepare the worker's copy. */
const PREPARE_MS = 5 * 60_000;

/** The reply of the host: one event line. */
interface HostReply {
  event: string;
  [field: string]: unknown;
}

/** How the sync ended: its exit code, or the error that ended it. */
type SyncEnd = { code: number } | { error: unknown };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isLaunchSpec(value: unknown): value is RemoteLaunchSpec {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const spec = value as Record<string, unknown>;
  const strings = ['host', 'host_id', 'repo', 'team', 'worker', 'worker_id', 'agent', 'base_commit'];
  if (!strings.every((key) => typeof spec[key] === 'string')) return false;
  const workerId = spec.worker_id;
  if (typeof workerId !== 'string' || !REMOTE_WORKER_ID_PATTERN.test(workerId)) return false;
  return ['model', 'effort', 'role'].every((key) => spec[key] === null || typeof spec[key] === 'string');
}

function readSpec(path: string): RemoteLaunchSpec {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new RemoteError('bad_spec', `the spec file cannot be read: ${messageOf(error)}`);
  }
  if (!isLaunchSpec(value)) throw new RemoteError('bad_spec', 'the spec file does not hold a remote worker spec');
  return value;
}

function hostNamed(name: string, cwd: string): SshHost {
  const host = loadSshHosts(cwd).find((entry) => entry.name === name);
  if (host === undefined) throw new RemoteError('host_unknown', `no ssh host named ${name} is in the registry`);
  return host;
}

/** The worker of the team that the spec describes, with its remote record. Any other worker is a mismatch. */
async function workerOf(spec: RemoteLaunchSpec, cwd: string) {
  const config = await teamReadConfig(spec.team, cwd);
  if (config === null) throw new RemoteError('team_missing', 'the team of this worker has no state in the leader');
  const info = config.workers.find((entry) => entry.name === spec.worker);
  const remote = info?.remote;
  if (info === undefined || remote === undefined || remote.host !== spec.host || remote.worker_id !== spec.worker_id) {
    throw new RemoteError('worker_mismatch', 'the worker of the team is not this remote worker');
  }
  return { info, remote };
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

/** Checks the host: it must be the host the spec names, or nothing is started on it. */
async function probe(host: SshHost, spec: RemoteLaunchSpec, workspace: string): Promise<void> {
  const reply = await ask(
    host,
    {
      op: 'worker_probe',
      workspace,
      commits: [spec.base_commit],
      check: { agent: spec.agent, model: spec.model, effort: spec.effort, role: spec.role },
    },
    CALL_MS,
  );
  if (reply.event !== 'worker_probe') throw new RemoteError('probe_failed', 'the host did not answer the probe');
  if (reply.host_id !== spec.host_id) throw new RemoteError('peer_changed', 'the host of this worker has changed');
}

async function prepare(host: SshHost, spec: RemoteLaunchSpec): Promise<void> {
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
    PREPARE_MS,
  );
  if (reply.event !== 'prepared') throw new RemoteError('prepare_failed', 'the host did not prepare the worker');
}

/** Starts the agent with the launch attempt of the panel. The reply is the state of the worker after the start. */
async function start(host: SshHost, spec: RemoteLaunchSpec, attempt: string): Promise<HostReply> {
  const reply = await ask(
    host,
    {
      op: 'worker_start',
      worker_id: spec.worker_id,
      launch_attempt_id: attempt,
      resume_session_id: spec.resume_session_id,
      expect_attempt_id: spec.expect_attempt_id,
    },
    CALL_MS,
  );
  if (reply.event !== 'state') throw new RemoteError('start_failed', 'the host did not answer the start');
  return reply;
}

/** Records the link of the worker as ended, keeping the head fetched so far and the reason. */
async function markEnded(spec: RemoteLaunchSpec, cwd: string, attempt: string, reason: string): Promise<void> {
  const previous = await readRemoteLink(spec.team, spec.worker, cwd);
  await writeRemoteLink(spec.team, spec.worker, cwd, {
    host: spec.host,
    state: 'ended',
    since: new Date().toISOString(),
    launch_attempt_id: attempt,
    fetched_head: previous?.fetched_head ?? null,
    last_error: reason,
  });
}

/** Shows the agent's terminal through ssh. The session keeps the agent when the terminal leaves. Resolves when ssh has ended. */
function attachScreen(host: SshHost, workerId: string): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn('ssh', ['-tt', ...SSH_LIFE_ARGS, ...sshTargetArgs(host), `worker-attach ${workerId}`], {
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('error', (error) => {
      console.error(error.message);
      resolve();
    });
    child.on('close', () => {
      resolve();
    });
  });
}

/**
 * Takes the keys of the terminal while the link is down: they are dropped, and Ctrl+C resolves `onInterrupt`. Returns the function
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
 * Holds the terminal until the link is back or the sync ends. While the link is down, Ctrl+C stops the sync and ends with the interrupt
 * code; while it is up, the keys are dropped.
 */
async function waitWhileDisconnected(
  end: Promise<SyncEnd>,
  linked: Promise<'linked'>,
  isLinked: () => boolean,
  stop: () => void,
): Promise<SyncEnd | 'linked'> {
  let release = (): void => undefined;
  const interrupted = new Promise<SyncEnd>((resolve) => {
    release = holdTerminal(() => {
      if (isLinked()) return;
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

async function attach(specPath: string, cwd: string): Promise<number> {
  const spec = readSpec(specPath);
  const host = hostNamed(spec.host, cwd);
  const { info, remote } = await workerOf(spec, cwd);
  const attempt = attemptOf(info);
  await probe(host, spec, remote.workspace);
  await prepare(host, spec);

  const sync = { ended: false, linked: false };
  const controller = new AbortController();
  let markFirstSync = (): void => undefined;
  const firstSync = new Promise<'synced'>((resolve) => {
    markFirstSync = () => {
      resolve('synced');
    };
  });
  let wakeLinked = (): void => undefined;
  const end = syncRemoteWorker(specPath, {
    cwd,
    launchAttemptId: attempt,
    signal: controller.signal,
    onFirstSync: () => {
      markFirstSync();
    },
    onConnected: () => {
      sync.linked = true;
      wakeLinked();
    },
    onRetry: (retry) => {
      sync.linked = false;
      // The first loss of a connection is shown at once, even while the screen is up.
      if (retry.attempt === 1) process.stdout.write(`[omc] connection to ${spec.host} lost, retrying\n`);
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
  );
  // The agent starts only after the first sync has stored the start files, so an early end of the sync is the result.
  const early = await Promise.race([firstSync, end]);
  if (early !== 'synced') return exitCodeOf(early);

  let state: HostReply;
  try {
    state = await start(host, spec, attempt);
    if (state.alive !== true && !ranAttempt(state, attempt)) {
      throw new RemoteError('start_failed', `no agent of attempt ${attempt} is running for ${spec.worker}`);
    }
  } catch (error) {
    // Nothing is left to follow: the sync is stopped and its end awaited, so the link does not stay connected.
    controller.abort();
    await end;
    await markEnded(spec, cwd, attempt, messageOf(error));
    throw error;
  }
  // The agent of this attempt has run and ended: the sync ends once the host has drained the run, with the agent's exit code.
  if (state.alive !== true) return exitCodeOf(await end);

  for (;;) {
    await attachScreen(host, spec.worker_id);
    if (sync.ended) return exitCodeOf(await end);
    // The screen ended while the sync goes on. It is shown again once the link is back.
    const linked = new Promise<'linked'>((resolve) => {
      wakeLinked = () => {
        resolve('linked');
      };
    });
    const outcome = await waitWhileDisconnected(end, linked, () => sync.linked, () => controller.abort());
    if (outcome !== 'linked') return exitCodeOf(outcome);
  }
}

/**
 * Runs the panel of one remote worker and resolves with its exit code. Every error is reported on the terminal and gives 1.
 * The sync may still run when this resolves, until the host has drained the worker; the caller sets the exit code and lets the
 * process end when the sync has ended.
 */
export async function runRemoteAttach(specPath: string, cwd: string): Promise<number> {
  try {
    return await attach(specPath, cwd);
  } catch (error) {
    console.error(messageOf(error));
    return 1;
  }
}
